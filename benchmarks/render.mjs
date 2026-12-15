import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { compareReports } from './render-metrics.mjs';
import { importTv } from './render-tv.mjs';

const { values: args } = parseArgs({ options: {
  against: { type: 'string' }, tv: { type: 'string' },
  check: { type: 'boolean' }, update: { type: 'boolean' },
} });
if (args.check && args.update || args.tv && args.against) throw Error('Conflicting render benchmark modes');
const prefix = args.tv ? 'tv-render' : 'render';
const output = 'test-output/benchmarks';
const baseline = `benchmarks/${args.tv ? 'tv-' : ''}baseline.json`;
const readBaseline = async () => {
  const report = JSON.parse(await readFile(baseline, 'utf8'));
  if (report.target !== (args.tv ? 'webos-tv' : 'desktop-chromium')) throw Error('Wrong baseline target');
  return report;
};
await mkdir(output, { recursive: true });
const save = (name, result) => writeFile(`${output}/${prefix}-${name}.json`, JSON.stringify(result, null, 2) + '\n');
let reports;
if (args.tv) {
  const data = JSON.parse(await readFile(args.tv, 'utf8'));
  reports = ['base', 'opt'].map(variant => ({ version: 1, ...importTv(data, variant) }));
} else {
  const { runDesktop } = await import('./render-desktop.mjs');
  const dirs = args.against ? [resolve(args.against), resolve('dist')] : [resolve('dist')];
  reports = await runDesktop(dirs, save);
}
const current = reports.at(-1);
await save('latest', current);
console.table(current.scenes);
if (reports.length === 2) await save('reference', reports[0]);
if (args.check || reports.length === 2) {
  const previous = args.check ? (await readBaseline()).render : reports[0];
  if (!previous) throw Error(`No render baseline in ${baseline}; run with --update first`);
  const timingChanged = previous.timing !== current.timing;
  if (timingChanged) console.warn('Historical baseline uses send timing; new samples also validate dispatch timing.');
  const displayOnly = Boolean(args.tv && !args.check && !current.profile.fingerprint);
  const rows = compareReports(previous, current, Number(process.env.BENCHMARK_TOLERANCE ?? 0.15), { displayOnly });
  const lines = [
    `# Render benchmark: ${current.target}`, '',
    `Reference: ${previous.build.sha256 ?? previous.build.ipkSha256}`,
    `Candidate: ${current.build.sha256 ?? current.build.ipkSha256}`, '',
    ...(timingChanged ? ['Timing differs: historical send timing vs. validated dispatch timing.', ''] : []),
    ...(displayOnly ? ['Historical TV data without a workload fingerprint. Informational only.', ''] : []),
    '| Scene | Metric | Before | After | Change | Over budget |',
    '|---|---|---:|---:|---:|---|',
  ];
  for (const { scene, name, before, after, regression } of rows) {
    const delta = before ? `${((after / before - 1) * 100).toFixed(1)}%` : '—';
    const diagnostic = displayOnly || (args.tv && name !== 'rendererCpuMsPerKey');
    lines.push(`| ${scene} | ${name} | ${before} | ${after} | ${delta} | ${diagnostic ? 'n/a' : regression ? 'yes' : ''} |`);
    if (name === (args.tv ? 'rendererCpuMsPerKey' : 'totalCpuMsPerKey') || regression) console.log(lines.at(-1));
  }
  await writeFile(`${output}/${prefix}-comparison.md`, lines.join('\n') + '\n');
  if (args.check && rows.some(row => row.regression)) process.exitCode = 1;
}
if (args.update) {
  if (!args.tv && (process.env.RENDER_SCENES || current.profile.rounds < 3 || current.profile.keys !== 60)) {
    throw Error('A desktop baseline requires every scene, 60 keys and at least three rounds');
  }
  compareReports(current, current);
  const report = await readBaseline();
  report.render = current;
  await writeFile(baseline, JSON.stringify(report, null, 2) + '\n');
  console.log(`Updated ${baseline} (render only)`);
}
