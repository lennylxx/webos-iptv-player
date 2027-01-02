// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import '../probes/parser-entry.ts';
import { expect, it } from 'vitest';
import { openCachedPlaylist } from '../../src/services/idb-cache';
import { joinPlaylistRecord, PLAYLIST_CHUNK_SIZE, PLAYLIST_FIRST_CHUNK_SIZE, playlistChunkKey, playlistChunkRange } from '../../src/services/playlist-chunks';
import { FIXTURE_FORMATS } from '../shared/types.ts';
import { installBenchmarkFixture, rebuildBenchmarkCacheAccounting, rebuildBenchmarkDatabase } from './storage.ts';
import { installM3USearchFixture, installMixedScriptSearchFixture, installUniqueGroupFixture } from '../suites/search.ts';
import { installGuideTimelineFixture, restoreGuideTimelineFixture } from '../suites/guide.ts';
import { installAfterLeaveGuideFixture, restoreAfterLeaveGuideFixture } from './after-leave.ts';

it('keeps production playlist blocks readable across guide, search and group fixtures', async () => {
  await rebuildBenchmarkDatabase();
  const scale = PLAYLIST_FIRST_CHUNK_SIZE + PLAYLIST_CHUNK_SIZE + 1;
  const fixture = {
    ...FIXTURE_FORMATS, scale, accountId: 'a1', epgUrl: 'http://host/guide', backupKey: 'backup',
  };
  await installBenchmarkFixture(fixture);
  const read = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const db = await read(indexedDB.open('iptv'));
  const playlist = async () => {
    const store = db.transaction('playlist-cache').objectStore('playlist-cache');
    const key = FIXTURE_FORMATS.playlistKey;
    const [head, chunks] = await Promise.all([
      read(store.get(key)), read(store.getAll(IDBKeyRange.bound(...playlistChunkRange(key)))),
    ]);
    expect(chunks[1].channels).toMatchObject({ source: fixture.accountId, count: PLAYLIST_CHUNK_SIZE });
    expect(chunks[2].channels).toHaveLength(1);
    return joinPlaylistRecord(head, chunks)?.data;
  };
  try {
    expect(await playlist()).toMatchObject({ channels: expect.arrayContaining([
      expect.objectContaining({ id: 'ch1' }), expect.objectContaining({ id: '', name: 'RareChannelNeedle' }),
    ]) });
    const storedGuide = () => read(db.transaction('epg-cache').objectStore('epg-cache').get(fixture.epgUrl));
    const before = await storedGuide();
    const guide = await installGuideTimelineFixture(fixture);
    expect(guide.channels).toBe(scale);
    expect(JSON.stringify(guide).length).toBeLessThan(512);
    const timeline = await storedGuide();
    const blocks: string[] = timeline.data.programmes;
    const rows = blocks.flatMap(block => JSON.parse(block));
    expect(rows.length).toBe(scale * 2);
    expect(rows.filter((_, i) => i % 2).reduce((n, list) => n + list.length / 6, 0)).toBe(guide.programmes);
    await restoreGuideTimelineFixture(guide.original);
    expect(await storedGuide()).toEqual(before);
    await installMixedScriptSearchFixture(fixture);
    await installM3USearchFixture(fixture);
    await installUniqueGroupFixture(fixture);
    expect(await playlist()).toMatchObject({ channels: expect.arrayContaining([
      expect.objectContaining({ name: 'Канал 2005', group: 'Group 2005' }),
      expect.objectContaining({ name: 'RareChannelNeedle', group: `Group ${scale - 1}` }),
    ]) });
    const saved = await installAfterLeaveGuideFixture({ ...fixture, channels: scale, programmes: 1, offsetMinutes: 0 });
    restoreAfterLeaveGuideFixture(saved);

    const store = db.transaction('playlist-cache', 'readwrite').objectStore('playlist-cache');
    const last = playlistChunkKey(fixture.playlistKey, 2);
    const chunk = await read(store.get(last));
    store.delete(last);
    await read(store.put({ ...chunk, key: playlistChunkKey(fixture.playlistKey, 3) }));
    await expect(installUniqueGroupFixture(fixture)).rejects.toThrow('without the channel fixture');
  } finally {
    db.close();
  }
});

it('accepts a pristine cache before the first record publishes the accounting index', async () => {
  await rebuildBenchmarkDatabase();
  await expect(rebuildBenchmarkCacheAccounting()).resolves.toEqual({ bytes: 0, entries: 0 });
});

it('loads the seeded playlist through the selected Xtream account without a network refresh', async () => {
  await rebuildBenchmarkDatabase();
  const fixture = { ...FIXTURE_FORMATS, scale: 60, accountId: 'a1', epgUrl: 'http://host/guide', backupKey: 'seed' };
  await installBenchmarkFixture(fixture);
  await rebuildBenchmarkCacheAccounting();
  const cached = await openCachedPlaylist(null, fixture.accountId);
  expect(await cached?.readChannels()).toHaveLength(fixture.scale);
});
