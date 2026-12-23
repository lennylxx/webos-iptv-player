export type Platform = 'desktop' | 'tv';
export type Action = 'run' | 'check' | 'compare' | 'update';

export const suites = {
  core: {
    mode: 'report', prefix: '',
    phases: ['guide', 'navigation', 'parental', 'parsers', 'playlist-refresh', 'pointer', 'retained-memory', 'search', 'startup'],
  },
  footprint: { mode: 'report', prefix: 'footprint-', included: true },
  'memory-growth': {
    mode: 'report', prefix: 'growth-', cases: 'combined-xs,combined-l,account-s,account-m,account-l',
  },
  'cache-writes': { mode: 'report', prefix: 'cache-writes-', cases: 'combined-xs,account-l' },
  interactive: { mode: 'report', prefix: 'interactive-' },
  catalog: { mode: 'report', prefix: 'catalog-' },
  'after-leave': { mode: 'report', prefix: 'after-leave-', included: true },
  'large-playlist': { mode: 'print', prefix: 'large-playlist-', included: true },
  logos: { mode: 'report', prefix: 'logos-' },
  render: { mode: 'render', prefix: 'render-' },
} as const;

export type Suite = keyof typeof suites;
export const names = Object.keys(suites) as Suite[];

export function suiteName(name: string): Suite {
  const found = names.find(item => item === name);
  if (!found) throw new Error(`Unknown suite: ${name}. Use npm run bench -- list`);
  return found;
}

export function selectedSuite(env = process.env, args: string[] = []): Suite {
  const flags = names.filter(name => args.includes(`--${name === 'memory-growth' ? 'growth' : name}`));
  if (flags.length > 1 || (env.BENCHMARK_SUITE && flags.length && flags[0] !== env.BENCHMARK_SUITE)) {
    throw new Error('Run benchmark suites separately');
  }
  const name = suiteName(env.BENCHMARK_SUITE ?? flags[0] ?? 'core');
  if (env.BENCHMARK_PHASES !== undefined && name !== 'core') throw new Error('Only core accepts --phases');
  return name;
}

export function reportName(platform: Platform, suite: Suite) {
  return `${platform === 'tv' ? 'tv-' : ''}${suites[suite].prefix}latest.json`;
}

export function fullRun() {
  return names.filter(name => !('included' in suites[name]));
}
