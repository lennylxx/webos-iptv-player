import { expect, it } from 'vitest';
import { formatBaseline, parseBaseline } from './format.ts';
import { BENCHMARK_VERSION as version } from '../report/version.ts';

const desktop = { version, target: 'desktop-chromium' };

it.each([{}, { version: 1 }, { version: 3 }])('rejects unrecognized formats rather than upgrading them', input => {
  expect(() => parseBaseline(JSON.stringify(input))).toThrow(/format v2/);
});

it('keeps gates, diagnostic measurements and workload dimensions, not raw samples', () => {
  const report = { ...desktop, suites: {
    startup: { readyMs: 733, settle: { longTaskTotalMs: 168 } },
    channelList: { navigation: { p95: 3, samples: [2, 3] } },
    memory: { largePlaylistRefresh: { heapGrowthMiB: 2, rounds: 4, roundHeapMiB: [10, 12] } },
    interactive: { link: { m3u: {
      live: { interactiveMs: { p50: 40, p95: 50, samples: [40, 50] }, visibleMs: { p50: 31, samples: [31] } },
      heap: { totalPeakMiB: { p50: 60, samples: [60] } },
    } } },
  } };
  expect(parseBaseline(formatBaseline(report)).suites).toEqual({
    startup: { readyMs: 733, settle: { longTaskTotalMs: 168 } },
    channelList: { navigation: { p95: 3 } },
    memory: { largePlaylistRefresh: { heapGrowthMiB: 2, rounds: 4 } },
    interactive: { link: { m3u: {
      live: { interactiveMs: { p50: 40 }, visibleMs: { p50: 31 } },
      heap: { totalPeakMiB: { p50: 60 } },
    } } },
  });
});

it('shares only matching profile fields and preserves independently recorded device data', () => {
  const row = (liveEntries: number) => ({
    profile: { browserVersion: 'b1', appVersion: '2', liveEntries }, revision: 'r1', runs: 3,
  });
  const report = {
    ...desktop, browser: 'b0', appVersion: '1',
    memoryGrowth: { small: row(1), large: row(2) },
    cacheWrites: { small: row(1) },
    suites: { memory: { footprint: { profile: { browserVersion: 'b1', liveEntries: 2 } } } },
  };
  const encoded = formatBaseline(report);
  expect(encoded.match(/"browserVersion"/g)).toHaveLength(1);
  expect(encoded.match(/"revision"/g)).toHaveLength(1);
  expect(parseBaseline(encoded)).toEqual(report);
  expect(formatBaseline(parseBaseline(encoded))).toBe(encoded);
});

it('keeps older profiles intact when a single case changes browser and build', () => {
  const old = { profile: { browserVersion: 'b1', cpuRate: 1 }, revision: 'r1' };
  const saved = parseBaseline(formatBaseline({ ...desktop, memoryGrowth: { first: old, second: old } }));
  const next = { profile: { browserVersion: 'b2', cpuRate: 1 }, revision: 'r2' };
  const updated = { ...saved, memoryGrowth: { first: old, second: next } };
  expect(parseBaseline(formatBaseline(updated))).toEqual(updated);
});

it('rejects conflicting profile metadata rather than accepting an ambiguous comparison', () => {
  expect(() => parseBaseline(JSON.stringify({
    ...desktop,
    profileDefaults: { shared: { browserVersion: 'b1' } },
    catalog: { movies: { profile: { browserVersion: 'b2' } } },
  }))).toThrow('Conflicting profile field');
});

it.each(['desktop-chromium', 'webos-tv'])('stores the single %s environment once', target => {
  const browser = 'Chrome/1.2';
  const device = { screen: '1920x1080', sdkVersion: '1', modelName: 'model1' };
  const tv = target === 'webos-tv';
  const profile = tv ? { ...device, browserVersion: browser } : { browserVersion: '1.2' };
  const report = {
    version, target, browser,
    interactive: { browser },
    ...(tv ? { device: { ...device, userAgent: browser } } : { render: { version, profile: { browser: '1.2' } } }),
    memoryGrowth: { first: { profile: { ...profile, liveEntries: 1 } } },
    cacheWrites: { second: { profile: { ...profile, liveEntries: 2 } } },
  };
  const stored = formatBaseline(report);
  expect(stored.match(/1\.2/g)).toHaveLength(1);
  expect(parseBaseline(stored)).toEqual(report);
  const moved = { ...report, browser: 'Chrome/2.0' };
  expect(parseBaseline(formatBaseline(moved))).toEqual(moved);
});
