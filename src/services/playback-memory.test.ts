// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PlaybackMemory } from './playback-memory';
import { CONFIG } from '../config';

function boot(): PlaybackMemory {
  const memory = new PlaybackMemory();
  memory.beginSession();
  return memory;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('navigator', { userAgent: 'Web0S Chrome/120' });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('uses a lighter profile for large lists or older TVs, with no limit on desktop', () => {
  const memory = boot();
  expect(memory.compact()).toBe(false);
  memory.channels = 8622;
  expect(memory.compact()).toBe(true);
  memory.channels = 10;
  expect(memory.compact()).toBe(false);
  vi.stubGlobal('navigator', { userAgent: 'Web0S Chrome/53' });
  expect(memory.compact()).toBe(true);
  vi.stubGlobal('navigator', { userAgent: 'Chrome/120' });
  memory.channels = 57688;
  memory.start();
  expect(memory.compact()).toBe(false);
  expect(localStorage.length).toBe(0);
});

it('skips automatic resume for one boot after two recent interrupted starts on separate launches', () => {
  const first = boot();
  first.start();
  first.start();
  const second = boot();
  expect(second.recovery).toBe(false);
  second.start();
  const safe = boot();
  expect(safe.recovery).toBe(true);
  expect(safe.compact()).toBe(true);
  expect(boot().recovery).toBe(false);
});

it('clears the hint on stable playback or explicit exit, and ignores stale hints', () => {
  const first = boot();
  first.start();
  first.playing();
  vi.advanceTimersByTime(CONFIG.PLAYER.PROBE_DELAY_MS - 1);
  first.waiting();
  vi.advanceTimersByTime(1000);
  expect(localStorage.length).toBe(1);
  first.playing();
  vi.advanceTimersByTime(CONFIG.PLAYER.PROBE_DELAY_MS);
  expect(localStorage.length).toBe(0);
  first.start();
  first.finish();
  expect(localStorage.length).toBe(0);
  first.start();
  vi.advanceTimersByTime(60 * 60 * 1000);
  boot().start();
  expect(boot().recovery).toBe(false);
});

it('plays normally if local storage is unavailable', () => {
  vi.stubGlobal('localStorage', undefined);
  const memory = boot();
  memory.start();
  memory.finish();
  expect(memory.recovery).toBe(false);
});
