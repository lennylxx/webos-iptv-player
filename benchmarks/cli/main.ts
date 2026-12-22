import { parseConfig } from './config.ts';
import { suites, names, suiteName } from './registry.ts';
import { networkNames, sceneNames } from './scenes.ts';
import { run, runSteps } from './runner.ts';

const args = process.argv.slice(2);
if (args[0] === 'list' && args.length === 2) {
  try {
    const suite = suiteName(args[1]);
    console.log(`${suite} --scene: ${sceneNames[suite].join(', ')}`);
    if (suite === 'interactive') console.log(`--network: ${networkNames.join(', ')}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else if (!args.length || (args.length === 1 && ['list', '--help', '-h'].includes(args[0]))) {
  console.log('npm run bench -- <run|check|compare|update> [suite|all] [--tv] [--scene names] [--network names] [--case labels] [--input file]');
  console.log('npm run bench -- list <suite>  # available scenes');
  console.log('npm run bench -- cleanup --tv');
  console.table(names.map(name => {
    const suite = suites[name];
    return { suite: name, mode: suite.mode, cases: 'cases' in suite ? suite.cases : '' };
  }));
  console.log('Default: core on desktop. all: every supported suite. print: run only.');
} else {
  try {
    if (args[0] === 'cleanup' && args[1] === '--tv' && args.length === 2) {
      runSteps([{ args: ['benchmarks/cli/tv.ts', '--cleanup'], env: {} }]);
    } else run(parseConfig(args));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
