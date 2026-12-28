import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CONFIG } from '../config';
import { PlaybackPriority } from './playback-priority';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('leaves a quiet interval after playing and releases background work on stop or guide entry', async () => {
  const priority = new PlaybackPriority();
  const { signal } = new AbortController();
  priority.start();
  const ready = vi.fn();
  let guide = false;
  const pending = priority.waitForBackground(signal, () => guide).then(ready);
  priority.playing();
  await vi.advanceTimersByTimeAsync(CONFIG.PLAYER.PROBE_DELAY_MS + CONFIG.PLAYER.BACKGROUND_GAP_MS - 1);
  expect(ready).not.toHaveBeenCalled();
  priority.waiting();
  await vi.advanceTimersByTimeAsync(500);
  expect(ready).not.toHaveBeenCalled();
  guide = true;
  await vi.advanceTimersByTimeAsync(250);
  await pending;
  expect(ready).toHaveBeenCalledOnce();
  priority.stop();
  expect(priority.backgroundDelay()).toBe(0);
});

it('bounds the wait for one guide job even when the viewer keeps changing channels', async () => {
  const priority = new PlaybackPriority();
  priority.start();
  const ready = vi.fn();
  const pending = priority.waitForBackground(new AbortController().signal, () => false).then(ready);
  await vi.advanceTimersByTimeAsync(CONFIG.PLAYER.MAX_BACKGROUND_DELAY_MS - 1000);
  priority.start();
  expect(ready).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  await pending;
  expect(ready).toHaveBeenCalledOnce();
  priority.stop();
});
