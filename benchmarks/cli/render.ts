import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { compareRender, validateBaseline, type Report } from '../suites/render.ts';
import { importTv } from '../report/render-tv.ts';
import { formatBaseline, parseBaseline } from '../baseline/format.ts';
import { checkVersion } from '../report/version.ts';
import { prepareRender } from '../baseline/checkpoint.ts';
import { validateRender } from '../metrics/render.ts';
import { reportDirectory } from '../report/writer.ts';
import { checkHost } from '../metrics/desktop-host.ts';

const { values: args } = parseArgs({ options: {
  against: { type: 'string' }, tv: { type: 'string' }, device: { type: 'boolean' },
  check: { type: 'boolean' }, update: { type: 'boolean' }, saved: { type: 'boolean' },
} });
if (args.saved && (args.tv !== undefined || args.against !== undefined || !args.check)) throw Error('Use --saved only with --check');
const tv = args.device || args.tv !== undefined;
if (args.check && args.update || tv && args.against !== undefined || args.device && args.tv !== undefined) {
  throw Error('Conflicting render benchmark modes');
}
const prefix = tv ? 'tv-render' : 'render';
const output = reportDirectory();
const baseline = process.env.BENCHMARK_CANDIDATE ?? `benchmarks/${tv ? 'tv-' : ''}baseline.json`;
const readBaseline = async () => {
  const report = parseBaseline(await readFile(baseline, 'utf8')) as { target: string; render?: Report };
  checkVersion(report);
  if (report.target !== (tv ? 'webos-tv' : 'desktop-chromium')) throw Error('Wrong baseline target');
  return report;
};
const reference = args.check ? (await readBaseline()).render : undefined;
if (args.check && !reference) throw Error(`No render baseline in ${baseline}; run with --update first`);
if (reference) validateRender(reference);
const tolerance = Number(process.env.BENCHMARK_TOLERANCE ?? 0.15);
const gate = reference && { reference, tolerance };
const readOnly = args.device && args.saved;
if (!readOnly) await mkdir(output, { recursive: true });
const save = (name: string, result: unknown) => writeFile(`${output}/${prefix}-${name}.json`, JSON.stringify(result, null, 2) + '\n');
let reports: Report[];
if (args.saved) {
  reports = [JSON.parse(await readFile(`${output}/${prefix}-latest.json`, 'utf8'))];
} else if (args.device) {
  const { runInstalledTv } = await import('../platform/render-tv.ts');
  reports = [await runInstalledTv(process.env.TV_DEVICE || 'tv', undefined, gate)];
} else if (args.tv !== undefined) {
  const data: unknown = JSON.parse(await readFile(args.tv, 'utf8'));
  reports = ['base', 'opt'].map(variant => importTv(data, variant));
} else {
  const desktop = await import('../platform/render-desktop.ts');
  if (args.update && process.env.BENCHMARK_ALL === '1' && process.env.BENCHMARK_CANDIDATE) {
    const build = await desktop.fingerprint(resolve('dist'));
    await prepareRender(baseline, build.sha256, process.env.BENCHMARK_RESUME === '1');
  }
  const dirs = args.against ? [resolve(args.against), resolve('dist')] : [resolve('dist')];
  reports = await desktop.runDesktop(dirs, save, gate);
}
const current = reports[reports.length - 1];
if (current.target !== (tv ? 'tv' : 'desktop')) throw Error('Wrong render target');
validateRender(current);
if (!args.saved) await save('latest', current);
if (args.update && !tv && current.host !== undefined) checkHost(current.host);
if (args.update) validateBaseline(current, Boolean(process.env.RENDER_SCENES));
const comparison = reference || reports.length === 2
  ? compareRender(reference ?? reports[0], current, tolerance)
  : undefined;
console.table(current.scenes);
if (current.unsupported.length) console.log(`Unsupported: ${current.unsupported.join(', ')}`);
if (reports.length === 2) await save('reference', reports[0]);
if (comparison) {
  for (const line of comparison.highlights) console.log(line);
  if (!readOnly) await writeFile(`${output}/${prefix}-comparison.md`, comparison.markdown);
  if (args.check && comparison.regression) process.exitCode = 1;
}
if (args.update) {
  const report = await readBaseline();
  report.render = current;
  await writeFile(baseline, formatBaseline(report));
  console.log(`Updated ${baseline} (render only)`);
}
