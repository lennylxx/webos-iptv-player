// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { clearAllUserData } from './idb-user-data';

async function boot() {
  vi.resetModules();
  const { StorageService } = await import('./storage-service');
  await StorageService.init();
  const { PlaylistService } = await import('./playlist-service');
  const { channelKey } = await import('../utils/channel');
  const { flushCacheWrites } = await import('./idb-cache');
  await PlaylistService.load();
  return { list: PlaylistService, storage: StorageService, flushCacheWrites, channelKey };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await (await import('./idb-cache')).clearCachedPlaylist();
  await clearAllUserData();
  localStorage.clear();
});

const automatic = { preserveOnFailure: true };

it.each([false, true])('protects confirmed Live rows after a sibling fails (restart=%s)', async restart => {
  localStorage.setItem('iptv_playlists', JSON.stringify([
    { id: 'x', name: 'X', source: 'xtream', url: 'http://host', xtream: { username: 'u', password: 'p' } },
    { id: 'm', name: 'M', url: 'http://host/m' },
  ]));
  let phase = 'initial';
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/m')) {
      if (phase === 'partial') throw new Error('offline');
      return new Response('#EXTM3U\n#EXTINF:-1,Manual\nhttp://stream/m');
    }
    if (url.includes('get_live_streams') && phase !== 'outage') return new Response('[{"stream_id":101}]');
    if (url.includes('get.php')) return new Response(`#EXTM3U\n#EXTINF:-1,${phase}\nhttp://host/live/u/p/101.ts`);
    return new Response('{}');
  });
  const first = await boot();
  phase = 'partial';
  await first.list.refresh(undefined, automatic);
  await first.flushCacheWrites();
  const { list } = restart ? await boot() : first;
  phase = 'outage';
  await list.refresh();
  expect(list.channels[0].name).toBe('partial');
});

it('keeps a confirmed Live catalog when failures switch sources after first load', async () => {
  localStorage.setItem('iptv_playlists', JSON.stringify([
    { id: 'x', name: 'X', source: 'xtream', url: 'http://host', xtream: { username: 'u', password: 'p' } },
    { id: 'm', name: 'M', url: 'http://host/m' },
  ]));
  let initial = true;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/m')) {
      if (initial) throw new Error('offline');
      return new Response('#EXTM3U\n#EXTINF:-1,Manual\nhttp://stream/m');
    }
    if (initial && url.includes('get_live_streams')) return new Response('[{"stream_id":101,"direct_source":"http://edge/a"}]');
    if (url.includes('get.php')) return new Response('#EXTM3U\n#EXTINF:-1,Alpha\nhttp://edge/' + (initial ? 'a' : 'b'));
    return new Response('{}');
  });
  const first = await boot();
  expect(first.channelKey(first.list.channels[0])).toBe('xc:x:101');
  initial = false;
  await first.list.refresh(undefined, automatic);
  await first.flushCacheWrites();
  const next = await boot();
  await next.list.refresh(undefined, automatic);
  expect(next.list.channels.map(ch => ch.url)).toEqual(['http://edge/a', 'http://stream/m']);
  expect(next.channelKey(next.list.channels[0])).toBe('xc:x:101');
  await next.flushCacheWrites();
});

it.each([['a', 'b'], ['b', 'a']])('restores the retained source metadata after merging %s then %s', async (a, b) => {
  localStorage.setItem('iptv_playlists', JSON.stringify([a, b].map(id => ({ id, name: id, url: 'http://host/' + id }))));
  let offline = false;
  vi.stubGlobal('fetch', async (url: string) => {
    const id = url.slice(-1);
    if (offline && id === b) throw new Error('offline');
    if (offline) return new Response('#EXTM3U\n');
    const archive = id === 'a' ? 'catchup="default" catchup-days="3" catchup-source="http://host/archive/{utc}"' : '';
    return new Response(`#EXTM3U url-tvg="http://guide/${id}"\n#EXTINF:-1 tvg-id="${id}" tvg-logo="http://logo/${id}" group-title="Group ${id}" ${archive},Channel ${id}\nhttp://stream/shared`);
  });
  const first = await boot();
  expect(first.list.channels[0].playlistIds).toEqual([a, b]);
  await first.flushCacheWrites();
  const next = await boot();
  offline = true;
  await next.list.refresh(undefined, automatic);
  await next.flushCacheWrites();
  const { list } = await boot();
  expect(list.channels[0].playlistIds).toEqual([b]);
  expect(list.channels[0]).toMatchObject({ id: b, name: 'Channel ' + b, group: 'Group ' + b, logo: 'http://logo/' + b });
  expect(list.epgSources.map(s => s.url)).toEqual(['http://guide/' + b]);
  expect(list.channels[0].catchupSource).toBe(b === 'a' ? 'http://host/archive/{utc}' : '');
  expect(list.channels[0].catchupDays).toBe(b === 'a' ? 3 : 0);
});

it('caches healthy changes without confirming an unavailable Live catalog on restart', async () => {
  localStorage.setItem('iptv_playlists', JSON.stringify([
    { id: 'x', name: 'X', source: 'xtream', url: 'http://host', xtream: { username: 'u', password: 'p' } },
    { id: 'm', name: 'M', url: 'http://host/m' },
  ]));
  let name = 'First';
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/m')) return new Response(`#EXTM3U\n#EXTINF:-1,${name}\nhttp://stream/m`);
    if (url.includes('get.php') && name !== 'First') return new Response('#EXTM3U\n#EXTINF:-1,Alpha\nhttp://edge/a');
    return new Response('{}');
  });
  vi.stubGlobal('fetch', fetch);
  const first = await boot();
  expect(first.list.channels.map(ch => ch.name)).toEqual(['First']);
  name = 'Second';
  await first.list.refresh(undefined, automatic);
  await first.flushCacheWrites();
  fetch.mockClear();
  const next = await boot();
  expect(fetch).not.toHaveBeenCalled();
  expect(next.list.channels.map(ch => ch.name)).toEqual(['Alpha', 'Second']);
  expect(next.list.mayRecoverLiveKey('xc:x:101')).toBe(true);
  name = 'Third';
  await next.list.refresh(undefined, automatic);
  expect(next.list.mayRecoverLiveKey('xc:x:101')).toBe(true);
  await next.flushCacheWrites();
});

it('persists the latest successful channels and guides per source across outages and recovery', async () => {
  const ids = ['a', 'b', 'c'];
  localStorage.setItem('iptv_playlists', JSON.stringify(ids.map(id => ({ id, name: id, url: 'http://host/' + id }))));
  let sizes = [100, 200, 300];
  const fetch = vi.fn(async (url: string) => {
    const id = url.slice(-1);
    const count = sizes[ids.indexOf(id)];
    if (count === -1) throw new Error('offline');
    if (count === -2) return new Response('<html>Unavailable</html>');
    return new Response(count ? `#EXTM3U url-tvg="http://guide/${id}/${count}"\n` +
      Array.from({ length: count }, (_, i) => `#EXTINF:-1,${id}${i}\nhttp://stream/${id}/${i}\n`).join('') : '#EXTM3U\n');
  });
  vi.stubGlobal('fetch', fetch);
  const first = await boot();
  const counts = (list: typeof first.list) => ids.map(id => list.channels.filter(ch => ch.playlistIds.includes(id)).length);
  expect(counts(first.list)).toEqual(sizes);
  await first.flushCacheWrites();
  const startMs = Date.now() + 60000;
  first.storage.setReminders([{
    channelKey: first.channelKey(first.list.channels[300]), channelName: 'c0', playlistIds: ['c'],
    title: 'Program', startMs, stopMs: startMs + 60000,
  }]);
  await first.storage.flush();
  sizes = [120, 180, -1];
  await first.list.refresh(undefined, automatic);
  expect(counts(first.list)).toEqual([120, 180, 300]);
  sizes = [130, 190, -2];
  await first.list.refresh(undefined, automatic);
  await first.flushCacheWrites();
  fetch.mockClear();
  const next = await boot();
  expect(fetch).not.toHaveBeenCalled();
  expect(counts(next.list)).toEqual([130, 190, 300]);
  expect(next.list.epgSources.map(s => s.url)).toEqual(['http://guide/a/130', 'http://guide/b/190', 'http://guide/c/300']);
  expect(next.list.hasFailedSource(['c'])).toBe(true);
  const { ReminderService } = await import('./reminder-service');
  ReminderService.prune();
  expect(next.storage.getReminders()).toHaveLength(1);
  sizes = [130, 190, 250];
  await next.list.refresh(undefined, automatic);
  expect(counts(next.list)).toEqual(sizes);
  expect(next.list.hasFailedSource(['c'])).toBe(false);
  sizes = [130, 190, 0];
  await next.list.refresh(undefined, automatic);
  expect(counts(next.list)).toEqual(sizes);
  expect(next.list.epgSources).toHaveLength(2);
  sizes = [0, 0, 0];
  await next.list.refresh(undefined, automatic);
  await next.flushCacheWrites();
  fetch.mockClear();
  expect((await boot()).list.channels).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});
