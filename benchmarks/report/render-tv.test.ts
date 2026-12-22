import { describe, expect, it } from 'vitest';
import { importTv, type TvReport, type TvScene } from './render-tv.ts';
import { BENCHMARK_VERSION } from './version.ts';
import { defaults, scenes as names, timing } from '../fixtures/render.ts';
import { unavailableTrace } from '../driver/trace.ts';

const fingerprint = 'f'.repeat(64);
function report(): TvReport {
  const packages = ['a', 'b'].map(c => ({ appJsSha256: c.repeat(64), ipkSha256: 'c'.repeat(64) }));
  const rounds = Array.from({ length: defaults.rounds }, (_, i) => i + 1).flatMap(round => ['base', 'opt'].map((label, i) => {
    const renderer = [0, 3, 10, 1, 4][round - 1] + i;
    const scenes: Record<string, TvScene> = {};
    for (const name of names) {
      const times = Array.from({ length: defaults.keys }, (_, j) => j * timing.intervalMs);
      scenes[name] = {
        path: 'd'.repeat(64), rendererMs: renderer * defaults.keys, dispatches: times, traceDispatches: [...times],
        trace: { ...unavailableTrace, drawFramesPerKey: 2, idleDrawFramesPerSecond: 0 },
      };
    }
    return { label, round, version: '1.2.3', appJsSha256: packages[i].appJsSha256, scenes, fingerprint };
  }));
  return { formatVersion: 3, mode: 'compare', status: 'complete', dryRun: { status: 'complete', fingerprint }, packages, rounds };
}

describe('importTv', () => {
  it('rejects archived TV runs that measured CPU under tracing', () => {
    const data = report();
    Object.assign(data.dryRun, { mode: 'combined' });
    for (const round of data.rounds) Object.assign(round, { mode: 'combined' });
    expect(() => importTv(data, 'opt')).toThrow(/sampling mode/);
  });

  it('takes independent medians and exports only allowlisted data', () => {
    const data = report();
    Object.assign(data, { device: 'http://host/private' });
    Object.assign(data.dryRun, { report: 'http://host/private' });
    Object.assign(data.rounds[0].scenes, { private: { name: 'private' } });
    Object.assign(data.rounds[0].scenes.live.trace, { content: 'private' });
    const base = importTv(JSON.stringify(data), 'base');
    expect(base.version).toBe(BENCHMARK_VERSION);
    expect(base.profile).toMatchObject({ fingerprint, ...defaults, ...timing });
    expect(Object.keys(base.scenes)).toEqual(['live', 'groups', 'settings', 'sidebar', 'guideChannels', 'guidePrograms', 'menu', 'aspect']);
    expect(base.unsupported).toContain('scenes.guidePrograms.paintAreaPerKey');
    expect(base.scenes.live).toEqual({
      rendererCpuMsPerKey: 3, gpuCpuMsPerKey: null, totalCpuMsPerKey: null, ...unavailableTrace,
      drawFramesPerKey: 2, idleDrawFramesPerSecond: 0,
    });

    expect(JSON.stringify(base)).not.toContain('private');
    const opt = importTv(data, 'opt');
    expect(opt.scenes.live.rendererCpuMsPerKey).toBe(4);
    expect(opt.build).toEqual({ variant: 'opt', version: '1.2.3', ...data.packages[1] });
  });

  it.each([undefined, 1, 2, '3'])('rejects raw format version %s', formatVersion => {
    expect(() => importTv({ ...report(), formatVersion }, 'base')).toThrow(/format version/);
  });

  it('requires the same valid fingerprint in preflight and every measured build', () => {
    const data = report();
    for (const bad of [undefined, 'private', 'a'.repeat(64)]) {
      Object.assign(data.rounds[5], { fingerprint: bad });
      expect(() => importTv(data, 'base')).toThrow(/fingerprint/);
    }
    for (const bad of [undefined, 'private']) {
      Object.assign(data.dryRun, { fingerprint: bad });
      for (const r of data.rounds) Object.assign(r, { fingerprint: bad });
      expect(() => importTv(data, 'base')).toThrow(/fingerprint/);
    }
  });

  it('rejects changes in trace capabilities within or across builds', () => {
    const data = report();
    data.rounds[2].scenes.settings.trace.rasterTasksPerKey = 0;
    expect(() => importTv(data, 'base')).toThrow(/incomplete/);
    for (const r of data.rounds) if (r.label === 'base') r.scenes.settings.trace.rasterTasksPerKey = 0;
    expect(() => importTv(data, 'base')).toThrow(/capabilities/);
  });

  it.each<(d: TvReport) => void>([
    d => { d.status = 'failed'; },
    d => { d.rounds.pop(); },
    d => { d.rounds[0].round = 2; },
    d => { d.rounds[3].appJsSha256 = d.packages[0].appJsSha256; },
    d => { d.rounds[4].version = '1.2.4'; },
    d => { for (const r of d.rounds) r.version = 'http://host/private'; },
    d => { delete d.rounds[4].scenes.sidebar; },
    d => { d.rounds[2].scenes.settings.traceDispatches!.pop(); },
    d => { d.rounds[0].scenes.live.dispatches.pop(); },
    d => { d.rounds[0].scenes.live.dispatches[1] = 200; },
    d => { d.rounds[0].scenes.live.rendererMs = -1; },
    d => { d.rounds[0].scenes.live.path = 'f'.repeat(64); },
    d => { delete d.rounds[0].scenes.live.trace.rasterTasksPerKey; },
  ])('rejects invalid report evidence', change => {
    const data = report();
    change(data);
    expect(() => importTv(data, 'base')).toThrow(/^Invalid TV report: [a-z -]+$/i);
  });

  it('rejects invalid selectors and malformed JSON without echoing input', () => {
    expect(() => importTv(report(), 'private')).toThrow('Invalid TV report: variant');
    expect(() => importTv('private', 'base')).toThrow(/^Invalid TV report: JSON$/);
  });
});
