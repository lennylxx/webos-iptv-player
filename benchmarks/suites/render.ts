import { compareReports, validateRender, type RenderReport } from '../metrics/render.ts';
import { defaults, scenes } from '../fixtures/render.ts';

export type Report = RenderReport & {
  build: { sha256?: string; ipkSha256?: string; appJsSha256?: string };
};

export function validateBaseline(current: Report, partial: boolean) {
  validateRender(current);
  if (partial || scenes.some(name => !current.scenes[name]) || current.profile.rounds < 3 || current.profile.keys !== defaults.keys) {
    throw Error(`A render baseline requires every scene, ${defaults.keys} keys and at least three rounds`);
  }
}

export function compareRender(previous: Report, current: Report, tolerance: number) {
  const rows = compareReports(previous, current, tolerance);
  const hash = (report: Report) => report.build.sha256 ?? report.build.ipkSha256 ?? report.build.appJsSha256;
  const lines = [
    `# Render benchmark: ${current.target}`, '',
    `Reference: ${hash(previous)}`,
    `Candidate: ${hash(current)}`, '',
    '| Scene | Metric | Before | After | Change | Over budget |',
    '|---|---|---:|---:|---:|---|',
  ];
  const highlights: string[] = [];
  for (const { scene, name, before, after, regression } of rows) {
    const delta = before ? `${((after / before - 1) * 100).toFixed(1)}%` : '—';
    const line = `| ${scene} | ${name} | ${before} | ${after} | ${delta} | ${regression ? 'yes' : ''} |`;
    lines.push(line);
    if (name === 'rendererCpuMsPerKey' || name === 'totalCpuMsPerKey' || regression) highlights.push(line);
  }
  if (current.unsupported.length) lines.push('', 'Unsupported:', ...current.unsupported.map(path => `- ${path}`));
  return { markdown: lines.join('\n') + '\n', highlights, regression: rows.some(row => row.regression) };
}
