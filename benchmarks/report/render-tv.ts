import { defaults, scenes, timing, viewport } from '../fixtures/render.ts';
import { collectedRender, compareReports, paced, stableRender, type Metrics, type RenderGate } from '../metrics/render.ts';
import { unavailableTrace } from '../driver/trace.ts';
import { BENCHMARK_VERSION } from './version.ts';

export interface TvScene {
  path: string;
  dispatches: number[];
  traceDispatches: number[] | null;
  rendererMs: number;
  trace: Metrics;
}

export interface TvRound {
  appJsSha256: string;
  version: string;
  fingerprint: string;
  scenes: Record<string, TvScene>;
}

export interface TvReport {
  mode: string;
  status: string;
  formatVersion: 3;
  dryRun: { status: string; fingerprint: string };
  packages: { appJsSha256: string; ipkSha256: string }[];
  rounds: (TvRound & { label: string; round: number })[];
}

const variants = ['base', 'opt'];
const sha256 = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export class TvReportError extends Error {}

function requireField(ok: unknown, field: string): asserts ok {
  if (!ok) throw new TvReportError(`Invalid TV report: ${field}`);
}

function readScene(scene: TvScene, path: string, keys: number): Metrics {
  requireField(sha256(path) && scene?.path === path, 'focus path');
  for (const times of [scene.dispatches, scene.traceDispatches].filter(t => t !== null)) {
    requireField(Array.isArray(times) && times.length === keys && times[0] === 0 && paced(times, timing.intervalMs), 'key hits');
  }
  requireField(scene.dispatches !== null && Number.isFinite(scene.rendererMs) && scene.rendererMs >= 0, 'renderer');
  const trace: Metrics = {};
  for (const name of Object.keys(unavailableTrace)) {
    const value = scene.trace?.[name];
    requireField(value === null || (scene.traceDispatches !== null && Number.isFinite(value) && value >= 0), 'trace');
    trace[name] = value;
  }
  // webOS's GPU process serves other apps; its CPU time is not attributable.
  return { rendererCpuMsPerKey: scene.rendererMs / keys, gpuCpuMsPerKey: null, totalCpuMsPerKey: null, ...trace };
}

export type StoppedScenes = ReadonlyMap<string, { path: string; count: number }>;

function sceneSamples(rounds: TvRound[], name: string, keys: number) {
  const path = rounds[0].scenes?.[name]?.path;
  return rounds.map(r => readScene(r.scenes?.[name], path, keys));
}

export function stableTvScene(rounds: TvRound[], name: string, keys: number, gate?: RenderGate) {
  const samples = sceneSamples(rounds, name, keys);
  const traced = rounds[0].scenes[name].traceDispatches !== null;
  return rounds.every(r => (r.scenes[name].traceDispatches !== null) === traced)
    && stableRender(name, samples, gate);
}

export function summarizeTv(rounds: TvRound[], plan = { ...defaults, selected: scenes }, stopped: StoppedScenes = new Map()) {
  const counts = plan.selected.map(name => stopped.get(name)?.count ?? plan.rounds);
  requireField(rounds.length === Math.max(...counts), 'rounds');
  const { version, appJsSha256, fingerprint } = rounds[0];
  requireField(rounds.every(r => !('mode' in r) || r.mode === 'separate'), 'sampling mode');
  requireField(typeof version === 'string' && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)
    && sha256(appJsSha256) && rounds.every(r => r.version === version && r.appJsSha256 === appJsSha256), 'build identity');
  requireField(sha256(fingerprint) && rounds.every(r => r.fingerprint === fingerprint), 'fingerprint');
  const paths: Record<string, string> = {}, samples: Record<string, Metrics[]> = {};
  for (const name of plan.selected) {
    paths[name] = rounds[0].scenes?.[name]?.path;
    const count = stopped.get(name)?.count ?? plan.rounds;
    requireField(rounds.slice(count).every(r => !(name in r.scenes)), 'unexpected stopped scene');
    samples[name] = sceneSamples(rounds.slice(0, count), name, plan.keys);
  }
  return { version: BENCHMARK_VERSION, target: 'tv', timing: 'dispatch', paths,
    profile: { rounds: plan.rounds, keys: plan.keys, ...timing, viewport, fingerprint },
    build: { version, appJsSha256 }, ...collectedRender(samples, plan.rounds) };
}

export function importTv(raw: unknown, variant: string) {
  requireField(variants.includes(variant), 'variant');
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { throw new Error('Invalid TV report: JSON'); }
  }
  const input = raw as TvReport;
  requireField(input?.formatVersion === 3, 'format version');
  requireField(input.mode === 'compare' && input.status === 'complete'
    && input.dryRun?.status === 'complete', 'completion');
  requireField(Array.isArray(input.packages) && input.packages.length === 2
    && input.packages.every(p => sha256(p?.appJsSha256) && sha256(p.ipkSha256))
    && input.packages[0].appJsSha256 !== input.packages[1].appJsSha256, 'packages');
  requireField(Array.isArray(input.rounds) && input.rounds.length === variants.length * defaults.rounds, 'rounds');
  const { fingerprint } = input.dryRun;
  requireField(!('mode' in input.dryRun) || input.dryRun.mode === 'separate', 'sampling mode');
  requireField(sha256(fingerprint), 'fingerprint');
  const reports = variants.map((label, i) => {
    const rounds = input.rounds.filter(r => r?.label === label);
    requireField(rounds.length === defaults.rounds && rounds.every((_, j) => rounds.some(r => r.round === j + 1)), 'rounds');
    const { ipkSha256, appJsSha256 } = input.packages[i];
    const report = summarizeTv(rounds);
    requireField(report.build.appJsSha256 === appJsSha256, 'build identity');
    requireField(report.profile.fingerprint === fingerprint, 'fingerprint');
    return { ...report, build: { variant: label, ...report.build, ipkSha256 } };
  });
  compareReports(reports[0], reports[1]);
  return reports[variants.indexOf(variant)];
}
