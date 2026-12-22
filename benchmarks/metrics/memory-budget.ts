// LG's webOS app memory recommendation: "We recommend less than 250MB"
// (https://forum.webostv.developer.lge.com/t/this-app-will-now-restart-to-free-up-memory/5605),
// read as MiB. Report only: set `enforced` to make an over-budget metric fail.
export const webosMemoryBudget = { mib: 250, enforced: false };

interface BudgetRow {
  metric: string;
  valueMiB: number;
  share: number;
  over: boolean;
  maxMiB: number | null;
  maxShare: number | null;
  maxOver: boolean;
}

interface HeapMetrics {
  totalPeakMiB?: { p50: number; max?: number };
  [key: string]: unknown;
}

export interface BudgetSuites {
  memoryGrowth?: Record<string, {
    peakRssMiB?: number | null;
    maxPeakRssMiB?: number;
    combinedPeakMiB?: number | null;
    maxPeakMiB?: number;
  }>;
  interactive?: Record<string, Record<string, { heap?: HeapMetrics }>>;
  memory?: { highWaterMiB?: number; [key: string]: unknown };
  parsers?: unknown;
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export function budgetRows(report: { target: string; suites?: BudgetSuites }, budgetMiB = webosMemoryBudget.mib) {
  const rows: BudgetRow[] = [];
  const add = (metric: string, valueMiB: number, maxMiB: number | null = null) => rows.push({
    metric,
    valueMiB,
    share: valueMiB / budgetMiB,
    over: valueMiB > budgetMiB,
    maxMiB,
    maxShare: maxMiB === null ? null : maxMiB / budgetMiB,
    maxOver: maxMiB !== null && maxMiB > budgetMiB,
  });
  for (const [label, result] of Object.entries(report.suites?.memoryGrowth ?? {})) {
    if (isNumber(result.peakRssMiB)) {
      add(`memoryGrowth.${label}.peakRssMiB`, result.peakRssMiB, result.maxPeakRssMiB);
    }
    if (isNumber(result.combinedPeakMiB)) {
      add(`memoryGrowth.${label}.combinedPeakMiB`, result.combinedPeakMiB, result.maxPeakMiB);
    }
  }
  for (const [network, flows] of Object.entries(report.suites?.interactive ?? {})) {
    for (const [flow, result] of Object.entries(flows ?? {})) {
      const peak = result?.heap?.totalPeakMiB;
      if (isNumber(peak?.p50)) {
        add(`interactive.${network}.${flow}.heap.totalPeakMiB`, peak.p50, isNumber(peak.max) ? peak.max : null);
      }
    }
  }
  if (report.target !== 'webos-tv') return rows;
  // VmHWM is never reset, so it is reported once, from the end of the run.
  if (isNumber(report.suites?.memory?.highWaterMiB)) add('memory.highWaterMiB', report.suites.memory.highWaterMiB);
  const walk = (value: unknown, prefix: string) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    // Without the RSS sampler, peakRssMiB falls back to VmHWM and has no delta.
    if ('peakRssMiB' in value && isNumber(value.peakRssMiB)
      && (!('peakRssDeltaMiB' in value) || value.peakRssDeltaMiB !== null)) {
      add(`${prefix}.peakRssMiB`, value.peakRssMiB);
    }
    for (const [key, child] of Object.entries(value)) walk(child, `${prefix}.${key}`);
  };
  walk(report.suites?.parsers, 'parsers');
  walk(report.suites?.memory, 'memory');
  return rows;
}

// An enforced budget gates the p50, as the regression gates do; a max over
// it is a warning, since the max of a few runs is noisy.
export function budgetFails(rows: BudgetRow[], enforced = webosMemoryBudget.enforced) {
  return enforced && rows.some(row => row.over);
}

const percent = (share: number) => `${(share * 100).toFixed(1)}%`;

export function formatBudget(rows: BudgetRow[], budgetMiB = webosMemoryBudget.mib, enforced = webosMemoryBudget.enforced) {
  const title = `webOS memory budget: ${budgetMiB} MiB (LG's ${budgetMiB} MB read as MiB; `
    + `${enforced ? 'enforced' : 'report only'})`;
  if (!rows.length) return [`${title}: no applicable metrics in this report (run --interactive, --growth or --tv)`];
  const width = Math.max(40, ...rows.map(row => row.metric.length));
  const hasMax = rows.some(row => row.maxMiB !== null);
  const lines = [
    title,
    [
      'metric'.padEnd(width), 'latest'.padStart(10), 'budget'.padStart(9),
      ...(hasMax ? ['max'.padStart(10), 'budget'.padStart(9)] : []),
    ].join(' '),
    ...rows.map(row => [
      row.metric.padEnd(width),
      row.valueMiB.toFixed(1).padStart(10),
      percent(row.share).padStart(9),
      ...(hasMax ? [
        (row.maxMiB === null ? '' : row.maxMiB.toFixed(1)).padStart(10),
        (row.maxShare === null ? '' : percent(row.maxShare)).padStart(9),
      ] : []),
      row.over ? 'OVER BUDGET' : row.maxOver ? 'MAX OVER BUDGET' : '',
    ].join(' ').trimEnd()),
  ];
  if (rows.some(row => row.metric.startsWith('interactive.'))) {
    lines.push('totalPeakMiB: highest sampled sum of the page and Worker JS heaps; latest is the p50 of runs.');
  }
  if (rows.some(row => row.metric.endsWith('.combinedPeakMiB'))) {
    lines.push('combinedPeakMiB: sampled page and Worker heaps plus backing storage; latest is the p50 of runs.');
  }
  if (rows.some(row => row.metric === 'memory.highWaterMiB')) {
    lines.push('memory.highWaterMiB: renderer peak RSS since the process started (VmHWM).');
  }
  if (rows.some(row => row.metric.endsWith('.peakRssMiB'))) {
    lines.push('peakRssMiB: renderer RSS peak sampled during that phase.');
  }
  return lines;
}
