import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { checkpointFile } from '../baseline/checkpoint.ts';
import { createRequire } from 'node:module';
import type { Config } from './config.ts';
import { publishBaseline } from '../baseline/publish.ts';
import { configuredDevice } from '../platform/device.ts';

const resolve = createRequire(import.meta.url).resolve;

interface Step {
  npm?: boolean;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export function plan({ action, platform, suite, selection, inputs, phases, scene, network, against, resume }: Config): Step[] {
  if (resume && suite !== 'render') return [];
  const tv = platform === 'tv';
  const env: NodeJS.ProcessEnv = { BENCHMARK_SUITE: suite, BENCHMARK_CASE: selection, BENCHMARK_PHASES: phases };
  env.BENCHMARK_ACTION = action;
  env.BENCHMARK_SCENE = scene;
  env.BENCHMARK_NETWORK = network;
  if (suite === 'interactive' && (scene || network)) {
    env.BENCHMARK_INTERACTIVE_FLOWS = scene;
    env.BENCHMARK_INTERACTIVE_NETWORKS = network;
  }
  if (suite === 'after-leave' && scene) env.BENCHMARK_AFTER_LEAVE_SCENARIOS = scene;
  if (suite === 'render' && scene) env.RENDER_SCENES = scene;
  env.BENCHMARK_RESUME = resume ? '1' : undefined;
  if (suite === 'memory-growth' && !tv) env.BENCHMARK_INTERACTIVE_CPU_RATE = '1';
  const steps: Step[] = [];
  const npm = (script: string) => {
    steps.push({ npm: true, args: ['run', script], env });
  };
  if (suite === 'render') {
    if (!tv && action !== 'compare') npm('build');
    const args = ['benchmarks/cli/render.ts'];
    if (inputs.length) args.push('--tv', inputs[0]);
    else if (tv) args.push('--device');
    if (against) args.push('--against', against);
    if (action === 'compare' && !inputs.length) args.push('--saved');
    if (action !== 'run') args.push(action === 'update' ? '--update' : '--check');
    steps.push({ args, env });
    return steps;
  }
  if (action !== 'compare' && !inputs.length) {
    steps.push({ args: ['benchmarks/probes/build-parser-bundle.ts'], env });
    steps.push({ args: tv ? ['benchmarks/cli/tv.ts']
      : [resolve('@playwright/test/cli'), 'test', '--config', 'benchmarks/playwright.config.ts'], env });
  }
  if (action !== 'run') {
    const args = ['benchmarks/baseline/compare.ts'];
    if (tv) args.push('--tv');
    if (action === 'update') args.push('--update');
    steps.push({ args: [...args, ...inputs], env });
  }
  return steps;
}

export function runSteps(steps: Step[]) {
  for (const step of steps) {
    const args = [...step.args];
    if (args[0] === 'benchmarks/cli/tv.ts' || args[0] === 'benchmarks/cli/render.ts') {
      args.unshift('--experimental-default-type=module');
    }
    const npm = step.npm && process.env.npm_execpath;
    if (npm) args.unshift(npm);
    const result = spawnSync(step.npm && !npm ? 'npm' : process.execPath, args, {
      env: { ...process.env, ...step.env }, stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.signal) throw new Error(`Benchmark stopped by ${result.signal}`);
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      return;
    }
  }
}

export function run(configs: Config[]) {
  const [first] = configs;
  const all = configs.length > 1;
  const tv = first.platform === 'tv';
  const device = tv && first.action !== 'compare' && !first.inputs.length ? configuredDevice() : undefined;
  const steps = configs.flatMap(plan);
  for (const { env } of steps) {
    env.BENCHMARK_ALL = all ? '1' : undefined;
    env.BENCHMARK_CANDIDATE = undefined;
    if (device) {
      env.TV_DEVICE = device.name;
      env.BENCHMARK_DEVICE = JSON.stringify(device);
    }
  }
  if (all && first.action === 'update') {
    publishBaseline(`benchmarks/${tv ? 'tv-' : ''}baseline.json`, tv ? 'webos-tv' : 'desktop-chromium', file => {
      for (const step of steps) step.env.BENCHMARK_CANDIDATE = file;
      execute(steps);
      return !process.exitCode;
    });
    if (!tv && !process.exitCode) rmSync(checkpointFile, { force: true });
  } else execute(steps);
}

function execute(steps: Step[]) {
  let prepared = false;
  let previewBuilt = false;
  for (const step of steps) {
    if (process.exitCode) return;
    if (step.args[0] === 'benchmarks/probes/build-parser-bundle.ts') {
      if (prepared) continue;
      runSteps([{ args: [resolve('typescript/bin/tsc'), '-p', 'benchmarks/tsconfig.json'], env: {} }]);
      if (process.exitCode) return;
      prepared = true;
    }
    if (step.env.BENCHMARK_DEVICE && (step.args[0] === 'benchmarks/cli/tv.ts' || step.args[0] === 'benchmarks/cli/render.ts')) {
      if (JSON.stringify(configuredDevice()) !== step.env.BENCHMARK_DEVICE) throw new Error('Configured TV changed');
    }
    console.log(`[bench] ${step.env.BENCHMARK_SUITE}: ${step.args[0]}`);
    const preview = step.args.includes('benchmarks/playwright.config.ts');
    if (preview) step.env.BENCHMARK_PREVIEW_READY = previewBuilt ? '1' : undefined;
    runSteps([step]);
    if (preview && !process.exitCode) previewBuilt = true;
  }
}
