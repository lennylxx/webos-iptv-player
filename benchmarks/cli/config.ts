import { parseArgs } from 'node:util';
import { liveColumnCases, selectedGrowthCases } from '../fixtures/profiles.ts';
import { suites, suiteName, fullRun, type Action, type Platform, type Suite } from './registry.ts';
import { selectedPhases } from '../shared/phases.ts';
import { networkNames, sceneNames, selectionList } from './scenes.ts';

export interface Config {
  action: Action;
  platform: Platform;
  suite: Suite;
  selection?: string;
  scene?: string;
  network?: string;
  inputs: string[];
  phases?: string;
  against?: string;
  resume?: boolean;
}

export function parseConfig(args: string[]): Config[] {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      tv: { type: 'boolean' },
      case: { type: 'string' },
      scene: { type: 'string' },
      network: { type: 'string' },
      input: { type: 'string', multiple: true },
      phases: { type: 'string' },
      against: { type: 'string' },
      resume: { type: 'boolean' },
    },
  });
  const [action, name = 'core'] = positionals;
  if (positionals.length > 2 || (action !== 'run' && action !== 'check' && action !== 'compare' && action !== 'update')) {
    throw new Error('Expected run, check, compare or update and at most one suite');
  }
  const platform: Platform = values.tv ? 'tv' : 'desktop';
  if (values.resume && (action !== 'update' || name !== 'all' || values.tv)) {
    throw new Error('--resume requires a desktop update all');
  }
  if (name === 'all' && Object.keys(values).some(key => key !== 'tv' && key !== 'resume')) {
    throw new Error('Select one suite for workload or input options');
  }
  const requested = name === 'all' ? fullRun() : [suiteName(name)];
  return requested.map(suite => {
    const options = suites[suite];
    if (values.network !== undefined && suite !== 'interactive') throw new Error('--network requires interactive');
    const network = values.network === undefined ? undefined : selectionList(values.network, networkNames, 'network');
    const scene = values.scene === undefined ? undefined : selectionList(values.scene, sceneNames[suite], `${suite} scene`);
    if (scene || network) {
      if (values.case !== undefined || values.phases !== undefined || values.input || action === 'update') {
        throw new Error('Scene selections cannot be combined with update, --input, --case or --phases');
      }
      if (action !== 'run' && (suite === 'footprint' || suite === 'catalog' || suite === 'render')) {
        throw new Error(`Use run ${suite} for a scene selection`);
      }
    }
    const defaults = (name === 'all' || action !== 'compare') && !values.input;
    const selected = scene?.split(',') ?? [];
    const cases = selected.includes('live-columns')
      ? Array.from(new Set(selected.flatMap(s => s === 'live-columns' ? liveColumnCases : [s]))).join(',')
      : scene;
    const selection = values.case ?? ('cases' in options ? cases ?? (defaults ? options.cases : undefined) : undefined);
    if (selected.includes('pointer') && action !== 'run') throw new Error('The pointer scene only supports run');
    if (selected.includes('parental') && selected.some(s => s.startsWith('parental.'))) {
      throw new Error('Select parental or its individual sources, not both');
    }
    const phases = suite === 'core' && scene
      ? Array.from(new Set(selected.map(s => s.split('.')[0]))).join(',') : values.phases;
    return validate({ action, platform, suite, selection, scene, network, inputs: values.input ?? [], phases,
      against: values.against, resume: values.resume });
  });
}

function validate(config: Config) {
  const { action, platform, suite: name, selection, inputs, phases, against } = config;
  const suite = suites[name];
  const mode = suite.mode;
  if (mode === 'print' && action !== 'run') throw new Error(`${name} on ${platform} only prints results; use run`);
  if (selection !== undefined) {
    if (!('cases' in suite)) throw new Error(`${name} does not take --case`);
    selectedGrowthCases(selection);
  }
  if (inputs.some(input => !input.trim() || input.startsWith('-'))) throw new Error('Invalid --input path');
  if (phases !== undefined) {
    if (name !== 'core' || (action !== 'run' && action !== 'check' && !config.scene)) {
      throw new Error('--phases requires run or check core');
    }
    selectedPhases(phases);
  }
  if (against !== undefined && (!against || name !== 'render' || platform !== 'desktop' || action !== 'run')) {
    throw new Error('--against requires run render on desktop');
  }
  if (mode === 'render' && inputs.length) {
    if (inputs.length !== 1 || platform !== 'tv') throw new Error('TV render import requires one --input');
  } else if (inputs.length && (!('cases' in suite) || (action !== 'compare' && action !== 'update'))) {
    throw new Error('Saved inputs require compare or update with memory-growth or cache-writes');
  }
  return config;
}
