import { describe, expect, it } from 'vitest';
import { importTv } from './render-tv.mjs';

function report() {
  const packages = ['a', 'b'].map(c => ({ appJsSha256: c.repeat(64), ipkSha256: 'c'.repeat(64) }));
  const rounds = [1, 2, 3].flatMap(round => ['base', 'opt'].map((label, i) => {
    const renderer = [0, 3, 10][round - 1] + i;
    const gpu = [10, 0, 4][round - 1];
    const scenes = {};
    for (const [name, counts] of Object.entries({ live: [60], settings: [8, 7], groups: [30], sidebar: [30], guide: [30] })) {
      scenes[name] = {
        parts: counts.map(n => ({
          n, intervals: Array(n - 1).fill(150), byRole: { renderer: renderer * n, gpu: gpu * n }, frames: n * 2,
        })),
        metrics: { rendererMsPerKey: renderer, gpuMsPerKey: gpu, rendererDrawFramesPerKey: 2 },
      };
    }
    return { label, round, version: '1.2.3', appJsSha256: packages[i].appJsSha256, scenes };
  }));
  return { mode: 'compare', status: 'complete', dryRun: { status: 'complete' }, packages, rounds };
}

describe('importTv', () => {
  it('takes the median of paired round totals and exports only allowlisted data', () => {
    const data = report();
    data.device = data.dryRun.report = 'http://host/private';
    data.rounds[0].scenes.private = { name: 'private' };
    data.rounds[0].scenes.live.metrics.content = 'private';
    const base = importTv(JSON.stringify(data), 'base');
    expect(base.profile).toEqual({ fingerprint: null, rounds: 3, keysPerRound: { live: 60, groups: 30, settings: 15, sidebar: 30, guide: 30 } });
    expect(base.scenes.live).toEqual({
      rendererCpuMsPerKey: 3, gpuCpuMsPerKey: 4, totalCpuMsPerKey: 10, drawFramesPerKey: 2,
    });

    expect(JSON.stringify(base)).not.toContain('private');
    const opt = importTv(data, 'opt');
    expect(opt.scenes.live.totalCpuMsPerKey).toBe(11);
    expect(opt.build).toEqual({ variant: 'opt', version: '1.2.3', ...data.packages[1] });
  });

  it('requires the same anonymous fingerprint in preflight and every measured build; shared GPU is diagnostic only', () => {
    const data = report();
    data.formatVersion = 2;
    const fp = 'f'.repeat(64);
    data.dryRun.fingerprint = fp;
    for (const r of data.rounds) r.fingerprint = fp;
    const result = importTv(data, 'base');
    expect(result.profile.fingerprint).toBe(fp);
    expect(result.scenes.live).toMatchObject({ rendererCpuMsPerKey: 3, gpuCpuMsPerKey: 4, totalCpuMsPerKey: null });
    for (const bad of [undefined, 'private', 'a'.repeat(64)]) {
      data.rounds[5].fingerprint = bad;
      expect(() => importTv(data, 'base')).toThrow(/fingerprint/);
    }
    delete data.dryRun.fingerprint;
    for (const r of data.rounds) delete r.fingerprint;
    expect(() => importTv(data, 'base')).toThrow(/fingerprint/);
  });

  it('propagates unavailable counters without losing independent measurements or real zeros', () => {
    const data = report();
    delete data.rounds[2].scenes.settings.parts[1].byRole.gpu;
    data.rounds[4].scenes.settings.metrics.rendererDrawFramesPerKey = null;
    for (const r of data.rounds) {
      r.scenes.settings.metrics.rendererMsPerKey = 0;
      for (const part of r.scenes.settings.parts) part.byRole.renderer = 0;
    }
    expect(importTv(data, 'base').scenes.settings).toEqual({
      rendererCpuMsPerKey: 0, gpuCpuMsPerKey: null, totalCpuMsPerKey: null, drawFramesPerKey: null,
    });
  });

  it.each([
    d => { d.status = 'failed'; },
    d => { d.rounds.pop(); },
    d => { d.rounds[0].round = 2; },
    d => { d.rounds[3].appJsSha256 = d.packages[0].appJsSha256; },
    d => { d.rounds[4].version = '1.2.4'; },
    d => { for (const r of d.rounds) r.version = 'http://host/private'; },
    d => { delete d.rounds[4].scenes.sidebar; },
    d => { d.rounds[2].scenes.settings.parts.pop(); },
    d => { d.rounds[0].scenes.live.parts[0].intervals.pop(); },
    d => { d.rounds[0].scenes.live.metrics.gpuMsPerKey++; },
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
