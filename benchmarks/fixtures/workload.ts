import { positiveIntegerEnv, nonNegativeIntegerEnv } from '../shared/helpers.ts';
import { FIXTURE_FORMATS } from '../shared/types.ts';
import { largePlaylistCategoryFilter, largePlaylistFilteredChannels } from './large-playlist.ts';

export const SCALE = positiveIntegerEnv('BENCHMARK_SCALE', 50_000);
export const KEY_SAMPLES = positiveIntegerEnv('BENCHMARK_KEY_SAMPLES', 30);
export const QUERY_SAMPLES = positiveIntegerEnv('BENCHMARK_QUERY_SAMPLES', 5);
export const COLD_PLAYLIST_URL = 'http://host/cold-list.m3u';
export const FIXTURE = {
  scale: SCALE,
  ...FIXTURE_FORMATS,
  accountId: 'benchmark-x1',
  epgUrl: 'http://host/benchmark-epg',
  backupKey: '__tv_benchmark_backup__',
};

export function largePlaylistOptions() {
  const liveEntries = positiveIntegerEnv('BENCHMARK_LARGE_PLAYLIST_LIVE', 50_000);
  const full = {
    totalEntries: positiveIntegerEnv('BENCHMARK_LARGE_PLAYLIST_ENTRIES', 400_000),
    liveEntries,
    playlistBytes: positiveIntegerEnv('BENCHMARK_LARGE_PLAYLIST_BYTES', 128 * 1024 * 1024),
    sampleIntervalMs: positiveIntegerEnv('BENCHMARK_LARGE_PLAYLIST_SAMPLE_MS', 25),
    chunkBytes: positiveIntegerEnv('BENCHMARK_LARGE_PLAYLIST_CHUNK_BYTES', 64 * 1024),
    chunkDelayMs: nonNegativeIntegerEnv('BENCHMARK_LARGE_PLAYLIST_CHUNK_DELAY_MS', 0),
    expectedChannels: positiveIntegerEnv('BENCHMARK_LARGE_PLAYLIST_EXPECTED_CHANNELS', liveEntries),
    timeoutMs: positiveIntegerEnv('BENCHMARK_LARGE_PLAYLIST_TIMEOUT_MS', 600_000),
    accountId: 'benchmark-large-playlist',
  };
  const liveCategories = largePlaylistCategoryFilter();
  const filtered = {
    ...full, liveCategories, expectedChannels: largePlaylistFilteredChannels(liveEntries, liveCategories),
  };
  return { full, filtered };
}
