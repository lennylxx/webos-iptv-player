import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CONFIG } from '../config';
import type { Channel, EpgSource } from '../types';
import { EpgRefresher } from './epg-refresher';
import { EpgService } from './epg-service';

vi.mock('../utils/dom', () => ({ afterNextPaint: async () => {} }));
vi.mock('./playlist-service', () => ({ PlaylistService: {} }));
vi.mock('./storage-service', () => ({ StorageService: { getEpgRefreshIntervalMs: () => 60000 } }));
vi.mock('./epg-service', () => ({
  EpgService: {
    restoreCached: vi.fn(async () => {}),
    refresh: vi.fn(async () => true),
    getNextRefreshDelayMs: () => 0,
    getRefreshDelayAfterMs: () => 60000,
  },
}));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

it.each([
  { kind: 'manual', count: 1, hold: false },
  { kind: 'm3u', count: 1, hold: false },
  { kind: 'xtream', count: 1, hold: true },
  { kind: 'm3u', count: CONFIG.EPG.PLAYBACK_HOLD_CHANNELS, hold: true },
] as const)('loads the initial $kind guide for $count channels with the right playback priority', async test => {
  const sources: EpgSource[] = [{ url: 'http://host/guide', playlistIds: [], kind: test.kind }];
  const gate = vi.fn(async () => {});
  const refresher = new EpgRefresher(() => sources, () => {}, gate);
  refresher.startAfterPaint(sources, new Array<Channel>(test.count), false);
  await vi.advanceTimersByTimeAsync(1);
  expect(EpgService.refresh).toHaveBeenNthCalledWith(1, expect.any(Function), false, test.hold ? gate : undefined);
  await vi.advanceTimersByTimeAsync(60000);
  expect(EpgService.refresh).toHaveBeenNthCalledWith(2, expect.any(Function), false, gate);
  refresher.stop();
});
