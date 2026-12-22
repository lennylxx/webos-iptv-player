export interface DesktopHost {
  policy: 'default';
  platform: string;
  arch: string;
  rate: number;
  nativeMs: number;
  measuredMs: number;
  idleBefore: number;
  idleDuring: number;
}

export const idleBeforeFloor = 0.65;
export const idleDuringFloor = 0.60;
const outsideTolerance = (expected: number, actual: number) =>
  actual < expected * 0.85 || actual > expected * 1.15;
const positive = (n: number) => Number.isFinite(n) && n > 0;

export function checkHost(host: DesktopHost, rate?: number) {
  const reject = (why: string) => { throw Error(`Desktop environment not comparable: ${why}`); };
  if (!host || host.policy !== 'default' || typeof host.platform !== 'string' || !host.platform ||
      typeof host.arch !== 'string' || !host.arch ||
      !positive(host.nativeMs) || !positive(host.measuredMs) || !positive(host.rate) || host.rate < 1 ||
      ![host.idleBefore, host.idleDuring].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) {
    reject('invalid CPU calibration or load sample');
  }
  if (host.idleBefore < idleBeforeFloor || host.idleDuring < idleDuringFloor) {
    reject(`busy host (idle before ${Math.round(host.idleBefore * 100)}%, during ${Math.round(host.idleDuring * 100)}%)`);
  }
  if (rate !== undefined && host.rate !== rate) reject('calibration does not match the workload CPU rate');
  const actual = host.measuredMs / host.nativeMs;
  if (outsideTolerance(host.rate, actual)) {
    reject(`requested ${host.rate}x CPU slowdown, measured ${actual.toFixed(2)}x`);
  }
}

export function compareHosts(before?: DesktopHost, after?: DesktopHost, nativeOnly = false) {
  // Historical report pairs predate calibration. Never mix the two formats.
  if (before === undefined && after === undefined) return;
  if (!before || !after) throw Error('Desktop environment not comparable: missing CPU calibration; remeasure the uncalibrated side');
  checkHost(before);
  checkHost(after);
  if (before.platform !== after.platform || before.arch !== after.arch || (!nativeOnly && before.rate !== after.rate)) {
    throw Error('Desktop environment not comparable: platform or CPU rate changed');
  }
  if (Math.abs(Math.round(before.idleBefore * 1000) - Math.round(after.idleBefore * 1000)) > 100) {
    throw Error('Desktop environment not comparable: pre-run CPU load changed by more than 10 percentage points');
  }
  for (const key of ['nativeMs', 'measuredMs'] as const) {
    // Footprint uses an unthrottled page even when collected alongside core.
    if (nativeOnly && key === 'measuredMs') continue;
    if (outsideTolerance(before[key], after[key])) {
      throw Error(`Desktop environment not comparable: ${key} changed from ${before[key]} to ${after[key]}`);
    }
  }
}
