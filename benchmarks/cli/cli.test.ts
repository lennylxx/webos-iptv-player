import { describe, expect, it } from 'vitest';
import { parseConfig } from './config.ts';
import { plan } from './runner.ts';
import { selectedSuite } from './registry.ts';
import { reportDirectory } from '../report/writer.ts';

const steps = (...args: string[]) => parseConfig(args).flatMap(plan);

describe('benchmark selection', () => {
  it('routes logo checks to each target and forbids partial updates', () => {
    const [config] = parseConfig(['run', 'logos', '--scene', 'timeline,live']);
    expect(config.scene).toBe('live,timeline');
    expect(steps('check', 'logos', '--tv').slice(-1)[0].args).toEqual(['benchmarks/baseline/compare.ts', '--tv']);
    expect(() => parseConfig(['update', 'logos', '--scene', 'live'])).toThrow(/update/);
  });

  it.each(['desktop', 'tv'])('routes a scene to the %s collector without running other suites', platform => {
    const target = platform === 'tv' ? ['--tv'] : [];
    const selected = (suite: string, scene: string, ...options: string[]) =>
      steps('run', suite, '--scene', scene, ...target, ...options).slice(-1)[0].env;
    expect(selected('core', 'timeline')).toMatchObject({ BENCHMARK_PHASES: 'timeline' });
    expect(selected('interactive', 'searchCold', '--network', '50mbps')).toMatchObject({
      BENCHMARK_INTERACTIVE_FLOWS: 'searchCold', BENCHMARK_INTERACTIVE_NETWORKS: '50mbps',
    });
    expect(selected('render', 'live,sidebar')).toMatchObject({ RENDER_SCENES: 'live,sidebar' });
    expect(selected('after-leave', 'guide')).toMatchObject({ BENCHMARK_AFTER_LEAVE_SCENARIOS: 'guide' });
    for (const action of ['run', 'check', 'compare']) {
      const live = steps(action, 'memory-growth', '--scene', 'live-columns', ...target);
      expect(live[live.length - 1].env).toMatchObject({
        BENCHMARK_SCENE: 'live-columns', BENCHMARK_CASE: 'live-l,live-xl,live-xxl,live-mixed',
      });
    }
    expect(steps('run', 'memory-growth', ...target).slice(-1)[0].env.BENCHMARK_CASE).not.toContain('live-mixed');
    for (const suite of ['memory-growth', 'cache-writes']) {
      expect(selected(suite, 'account-m').BENCHMARK_CASE).toBe('account-m');
    }
    for (const [suite, scene] of [['footprint', 'xmltv'], ['catalog', 'renewals'], ['large-playlist', 'filtered']]) {
      expect(selected(suite, scene).BENCHMARK_SCENE).toBe(scene);
    }
  });

  it('reads the same isolated path for a saved selection and distinguishes different networks', () => {
    const directory = (...args: string[]) => reportDirectory(steps(...args).slice(-1)[0].env);
    const args = ['interactive', '--scene', 'searchCold,m3u', '--network', '50mbps'];
    const path = directory('run', ...args);
    expect(directory('check', ...args)).toBe(path);
    expect(directory('compare', 'interactive', '--scene', 'm3u,searchCold', '--network', '50mbps')).toBe(path);
    expect(path).not.toBe(directory('run', 'interactive', '--scene', 'm3u,searchCold'));
    expect(path).not.toBe(directory('run', 'interactive'));
  });

  it('rejects ambiguous, unknown and unsafe selections before starting any work', () => {
    for (const args of [
      ['run', 'all', '--scene', 'live'], ['run', 'render', '--scene', 'live,live'],
      ['run', 'core', '--scene', 'timeline,'], ['run', 'interactive', '--scene', 'guide'],
      ['run', 'interactive', '--network', 'invalid'], ['run', 'render', '--network', '50mbps'],
      ['run', 'core', '--scene', 'groups', '--phases', 'hover'],
      ['run', 'core', '--scene', 'parental,parental.vod'],
      ['check', 'core', '--scene', 'pointer'],
      ['update', 'memory-growth', '--scene', 'live-columns'],
      ['run', 'cache-writes', '--case', 'account-l', '--scene', 'account-m'],
      ['update', 'interactive', '--scene', 'searchCold'],
    ]) expect(() => steps(...args), args.join(' ')).toThrow();
  });
  it('resumes only the last desktop render stage of an atomic full update', () => {
    const resumed = steps('update', 'all', '--resume');
    expect(resumed.map(step => step.args)).toEqual([
      ['run', 'build'], ['benchmarks/cli/render.ts', '--update'],
    ]);
    expect(resumed[1].env.BENCHMARK_RESUME).toBe('1');
    expect(() => steps('update', 'all', '--resume', '--tv')).toThrow(/desktop update all/);
    expect(() => steps('check', 'all', '--resume')).toThrow(/desktop update all/);
  });
  it('selects supported suites once, without rerunning phases included in core', () => {
    expect(parseConfig(['run', 'all', '--tv']).map(c => c.suite)).toEqual(parseConfig(['run', 'all']).map(c => c.suite));
    expect(parseConfig(['check', 'all']).map(c => c.suite)).toEqual([
      'core', 'memory-growth', 'cache-writes', 'interactive', 'catalog', 'logos', 'render',
    ]);
    expect(() => parseConfig(['update', 'core', '--tv', '--phases', 'groups'])).toThrow(/phases/);
    const all = parseConfig(['compare', 'all']);
    expect(all.find(c => c.suite === 'memory-growth')?.selection).toContain('account-l');
    expect(all.find(c => c.suite === 'cache-writes')?.selection).toContain('combined-xs');
  });
  it.each(['interactive', 'after-leave', 'catalog', 'footprint'])('pairs %s with its own report', suite => {
    for (const target of [[], ['--tv']]) {
      const [, measure, compare] = steps('check', suite, ...target);
      expect(selectedSuite(measure.env)).toBe(suite);
      expect(selectedSuite(compare.env, compare.args)).toBe(suite);
    }
  });

  it('does not start a runner when comparing or updating saved reports', () => {
    expect(steps('compare', 'footprint', '--tv').map(step => step.args)).toEqual([
      ['benchmarks/baseline/compare.ts', '--tv'],
    ]);
    expect(steps('update', 'memory-growth', '--input', 'a.json', '--input', 'b.json').map(step => step.args))
      .toEqual([['benchmarks/baseline/compare.ts', '--update', 'a.json', 'b.json']]);
    expect(steps('compare', 'render').map(step => step.args)).toEqual([
      ['benchmarks/cli/render.ts', '--saved', '--check'],
    ]);
  });

  it('keeps the same selection through collection and comparison on both platforms', () => {
    for (const target of [[], ['--tv']]) {
      const [, measure, compare] = steps('check', 'memory-growth', '--case', 'account-l', ...target);
      expect(measure.args).toContain(target.length ? 'benchmarks/cli/tv.ts' : 'benchmarks/playwright.config.ts');
      expect(measure.env.BENCHMARK_CASE).toBe('account-l');
      expect(compare.env).toEqual(measure.env);
      expect(compare.args).toEqual(['benchmarks/baseline/compare.ts', ...target]);
    }
  });

  it('rejects selections that could compare stale data or launch the wrong workload', () => {
    expect(() => steps('check', 'large-playlist')).toThrow(/only prints/);
    expect(() => steps('update', 'large-playlist', '--tv')).toThrow(/only prints/);
    expect(steps('compare', 'render', '--tv')[0].args).toEqual(['benchmarks/cli/render.ts', '--device', '--saved', '--check']);
    expect(() => steps('run', 'cache-writes', '--case', 'unknown')).toThrow(/Unknown growth case/);
    expect(() => selectedSuite({ BENCHMARK_SUITE: 'interactive' }, ['--footprint'])).toThrow(/separately/);
  });
});
