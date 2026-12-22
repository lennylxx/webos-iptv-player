import { expect, it } from 'vitest';
import { checkHost, compareHosts, type DesktopHost } from './desktop-host.ts';

const host: DesktopHost = {
  policy: 'default', platform: 'p1', arch: 'a1', rate: 20,
  nativeMs: 10, measuredMs: 200, idleBefore: 0.8, idleDuring: 0.7,
};

it.each([
  { measuredMs: 75 }, { measuredMs: 235 }, { nativeMs: 0 }, { idleBefore: 0.64 },
  { idleDuring: 0.59 }, { idleBefore: Number.NaN }, { idleDuring: 2 },
])('rejects an unusable environment on either side: %j', change => {
  const bad = { ...host, ...change };
  expect(() => compareHosts(bad, host)).toThrow(/not comparable/);
  expect(() => compareHosts(host, bad)).toThrow(/not comparable/);
});

it('distinguishes calibration and idle drift from product timing', () => {
  checkHost({ ...host, idleBefore: 0.65, idleDuring: 0.6 });
  checkHost({ ...host, measuredMs: 170 });
  expect(() => checkHost(host, 4)).toThrow(/workload CPU rate/);
  compareHosts(host, { ...host, idleBefore: 0.7, nativeMs: 11, measuredMs: 210 });
  expect(() => compareHosts(host, { ...host, idleBefore: 0.68 })).toThrow(/load/);
  expect(() => compareHosts(host, { ...host, nativeMs: 13, measuredMs: 260 })).toThrow(/nativeMs/);
  expect(() => compareHosts(host, { ...host, arch: 'a2' })).toThrow(/platform/);
  expect(() => compareHosts(undefined, host)).toThrow(/missing CPU/);
  const native = { ...host, rate: 1, measuredMs: 10 };
  expect(() => compareHosts(host, native)).toThrow(/rate/);
  compareHosts(host, native, true);
});
