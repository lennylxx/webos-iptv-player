// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { Channel } from '../types';
import type { AspectRatio } from './aspect-ratio';
import { fnv1a } from '../utils/channel-identity';
import { initialLiveKeys, originalKeys } from './xtream-live-keys';
import { clearCachedPlaylist } from './idb-cache';
import { clearAllUserData, loadAllUserRecords } from './idb-user-data';

const accounts = ['a', 'b'].map(id => ({
  id, name: id, source: 'xtream' as const, url: 'http://host/panel',
  xtream: { username: id, password: 'old', liveOutput: 'ts' as const },
}));
const old = fnv1a('http://host/panel/live/b/old/101.ts?profile=hd');

async function boot() {
  // A delayed write from the previous instance must not replace the next test's cache.
  await (await import('./idb-cache')).flushCacheWrites();
  vi.resetModules();
  const { StorageService } = await import('./storage-service');
  await StorageService.init();
  return StorageService;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await (await import('./idb-cache')).flushCacheWrites();
  await clearCachedPlaylist();
  await clearAllUserData();
  localStorage.clear();
});

it('migrates an inactive account after a password and format change', async () => {
  localStorage.setItem('iptv_playlists', JSON.stringify(accounts));
  localStorage.setItem('iptv_favorites', JSON.stringify([old]));
  localStorage.setItem('iptv_parental_control', JSON.stringify({ itemRules: { ['live-channel|' + old]: 'protect' } }));
  localStorage.setItem('iptv_reminders', JSON.stringify([{ channelKey: old, startMs: 1000, stopMs: 2000 }]));
  const first = await boot();
  first.setPlaylists([accounts[0], { ...accounts[1], xtream: { username: 'b', password: 'new', liveOutput: 'm3u8' } }]);
  await first.flush();
  const saved = await boot();
  const pending = saved.liveChannelKeys().pending!;
  expect(JSON.stringify(pending)).not.toContain('old');
  const row = { url: 'http://host/panel/live/b/new/101.m3u8?token=1&profile=hd' } as Channel;
  const keys = new Set(pending.keys);
  expect(originalKeys(row, '101', pending.accounts[0], keys)).toEqual([]);
  expect(originalKeys(row, '101', pending.accounts[1], keys)).toContain(old);
  const stable = 'xc:b:101';
  await saved.migrateLiveChannels(new Map([[old, stable]]), {});
  await saved.flush();
  const next = await boot();
  expect(next.liveChannelKeys()).toEqual({});
  expect(next.getFavorites()).toEqual([stable]);
  expect(next.getParentalControl()?.itemRules).toEqual({ 'live-channel|xc%3Ab%3A101': 'protect' });
  expect(next.getReminders()).toMatchObject([{ channelKey: stable }]);
  expect((await loadAllUserRecords()).favorites).toEqual([{ key: 'favorite:' + stable, value: stable }]);
  next.setPlaylists([accounts[0]]);
  await next.flush();
  expect((await boot()).liveChannelKeys()).toEqual({});
});

it('matches an old CDN format with a catalog-confirmed direct address and fixed query', () => {
  const url = 'http://edge/live/b/old/101.ts?profile=hd';
  const keys = new Set([fnv1a(url)]);
  const pending = initialLiveKeys(accounts, keys).pending!;
  const ch = { url: url.replace('.ts', '.m3u8') + '&token=1', liveStreamId: '101', xtreamDirect: true } as Channel;
  expect(originalKeys(ch, '101', pending.accounts[1], keys)).toContain(fnv1a(url));
  expect(originalKeys({ ...ch, xtreamDirect: false }, '101', pending.accounts[0], keys)).toEqual([]);
});

it('matches a three-part opaque URL only when confirmed by the catalog', () => {
  const url = 'http://edge/net/tv/alpha';
  const keys = new Set([fnv1a(url)]);
  const pending = initialLiveKeys(accounts, keys).pending!;
  expect(originalKeys({ url, liveStreamId: '101', xtreamDirect: true } as Channel, '101', pending.accounts[1], keys)).toContain(fnv1a(url));
  expect(originalKeys({ url } as Channel, '101', pending.accounts[1], keys)).toEqual([]);
});

it('does not claim an edge URL from login details alone', () => {
  const url = 'http://edge/live/b/old/101.ts';
  const keys = new Set([fnv1a(url)]);
  const pending = initialLiveKeys(accounts, keys).pending!;
  const channel = { url, liveStreamId: '101' } as Channel;
  expect(originalKeys(channel, '101', pending.accounts[1], keys)).toEqual([]);
  expect(originalKeys(channel, '101', pending.accounts[0], keys)).toEqual([]);
});

it('does not claim the original portal of another account with identical login details', () => {
  const sources = [{ ...accounts[0], url: 'http://first' }, { ...accounts[0], id: 'b', url: 'http://second' }];
  const url = 'http://second/live/a/old/101.ts';
  const keys = new Set([fnv1a(url)]);
  const pending = initialLiveKeys(sources, keys).pending!;
  expect(originalKeys({ url } as Channel, '101', pending.accounts[0], keys)).toEqual([]);
  expect(originalKeys({ url } as Channel, '101', pending.accounts[1], keys)).toContain(fnv1a(url));
});

it('matches a catalog direct route across formats independently of the address ID', () => {
  const url = 'http://edge/live/other/pw/999.ts?profile=hd';
  const keys = new Set([fnv1a(url)]);
  const pending = initialLiveKeys(accounts, keys).pending!;
  const ch = { url: url.replace('.ts', '.m3u8'), liveStreamId: '101', xtreamDirect: true } as Channel;
  expect(originalKeys(ch, '101', pending.accounts[0], keys, pending.accounts)).toContain(fnv1a(url));
});

it.each(['live/b/old/999.ts', 'b/old/999'])('does not borrow a direct route from another portal: %s', route => {
  const url = 'http://host/panel/' + route;
  const keys = new Set([fnv1a(url)]);
  const pending = initialLiveKeys(accounts, keys).pending!;
  const ch = { url, liveStreamId: '101', xtreamDirect: true } as Channel;
  expect(originalKeys(ch, '101', pending.accounts[0], keys, pending.accounts)).toEqual([]);
});

it('does not claim another original account when an edited address matches it', () => {
  const url = 'http://host/panel/live/b/old/101.ts?profile=hd';
  const keys = new Set([old]);
  const pending = initialLiveKeys(accounts, keys).pending!;
  expect(originalKeys({ url } as Channel, '101', pending.accounts[0], keys)).toEqual([]);
});

it('collects both legacy variants for the migration', () => {
  const url = 'http://host/panel/live/b/old/101.ts';
  const protectedKey = fnv1a(url.replace('.ts', '.m3u8'));
  const keys = new Set([fnv1a(url), protectedKey]);
  const pending = initialLiveKeys(accounts, keys).pending!;
  expect(originalKeys({ url } as Channel, '101', pending.accounts[1], keys)).toEqual(expect.arrayContaining([fnv1a(url), protectedKey]));
});

it('keeps loaded favorites and locks when only the first upgrade marker write fails', async () => {
  localStorage.setItem('iptv_playlists', JSON.stringify(accounts));
  const db = await import('./idb-user-data');
  await db.applyUserChanges('favorites', [{ key: 'favorite:' + old, value: old }]);
  const itemRules = { ['live-channel|' + old]: 'protect' };
  await db.applyUserChanges('parental-control', [{ key: 'config', value: { itemRules } }]);
  vi.resetModules();
  const writes = await import('./idb-user-data');
  const failed = vi.spyOn(writes, 'applyUserChanges').mockRejectedValueOnce(new Error('marker failed'));
  try {
    const { StorageService: storage } = await import('./storage-service');
    await storage.init();
    expect(failed.mock.calls[0][1][0].key).toBe('xtream-live-keys');
    expect(storage.getFavorites()).toEqual([old]);
    expect(storage.getParentalControl()?.itemRules).toEqual(itemRules);
    expect(storage.liveChannelKeys().pending?.keys).toEqual([old]);
  } finally {
    failed.mockRestore();
  }
  const next = await boot();
  expect(next.getParentalControl()?.itemRules).toEqual(itemRules);
  expect(next.liveChannelKeys().pending?.keys).toEqual([old]);
});

it('rolls back only migrated preferences and keeps concurrent audio edits after restart', async () => {
  const storage = await boot();
  const original = { name: 'Track 1', lang: 'l1' };
  const edit = { name: 'Track 2', lang: 'l2' };
  storage.setAudioPref(old, original);
  await storage.flush();
  const db = await import('./idb-user-data');
  const failed = vi.spyOn(db, 'applyUserBatch').mockRejectedValueOnce(new Error('migration failed'));
  try {
    const migration = storage.migrateLiveChannels(new Map([[old, 'xc:a:101']]), {});
    storage.setAudioPref('xc:a:102', edit);
    await expect(migration).rejects.toThrow('migration failed');
    await storage.flush();
    expect(storage.getAudioPref(old)).toEqual(original);
    expect(storage.getAudioPref('xc:a:101')).toBeNull();
    expect(storage.getAudioPref('xc:a:102')).toEqual(edit);
    const next = await boot();
    expect(next.getAudioPref('xc:a:102')).toEqual(edit);
    expect(next.getAudioPref(old)).toEqual(original);
  } finally {
    failed.mockRestore();
  }
});

it('leaves the original records and migration candidates intact if the write fails', async () => {
  localStorage.setItem('iptv_playlists', JSON.stringify(accounts));
  localStorage.setItem('iptv_favorites', JSON.stringify([old]));
  const storage = await boot();
  const db = await import('./idb-user-data');
  const write = vi.spyOn(db, 'applyUserBatch').mockRejectedValueOnce(new Error('write failed'));
  const moves = new Map([[old, 'xc:b:101']]);
  try {
    await expect(storage.migrateLiveChannels(moves, {})).rejects.toThrow('write failed');
    expect(storage.getFavorites()).toEqual([old]);
    expect(storage.liveChannelKeys().pending?.keys).toEqual([old]);
    await storage.migrateLiveChannels(moves, {});
    expect((await boot()).getFavorites()).toEqual(['xc:b:101']);
  } finally {
    write.mockRestore();
  }
});

it.each([['ts', 'm3u8'], ['m3u8', 'ts']])('honors %s locks and reminders on %s without a catalog until recovery', async (from, to) => {
  const base = 'http://host/panel/live/a/old/101.';
  const key = fnv1a(base + from);
  localStorage.setItem('iptv_playlists', JSON.stringify([accounts[0]]));
  localStorage.setItem('iptv_reminders', JSON.stringify([{ channelKey: key, playlistIds: ['a'],
    channelName: 'Alpha', title: 'Show', startMs: 5000, stopMs: 6000 }]));
  let online = false;
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('get.php')
    ? '#EXTM3U\n#EXTINF:-1,Alpha\n' + base + to : online ? '[{"stream_id":101}]' : '{}'));
  const storage = await boot();
  const { PlaylistService } = await import('./playlist-service');
  const { ReminderService } = await import('./reminder-service');
  const { ParentalControlService: parental, liveParentalRequest } = await import('./parental-control');
  storage.setParentalControl({ ...parental.snapshot(), enabled: true, approvedSources: ['live|a'],
    pin: { algorithm: 'sha256', salt: 's1', digest: 'd1' }, itemRules: { ['live-channel|' + key]: 'protect' } });
  parental.reload();
  const [row] = await PlaylistService.load();
  expect(row.liveStreamId).toBeUndefined();
  expect(parental.protects(liveParentalRequest(row))).toBe(true);
  expect(ReminderService.has('xc:a:101', 5000)).toBe(true);
  expect(storage.getReminders()[0].channelKey).toBe(key);
  expect(storage.liveChannelKeys().pending?.keys).toContain(key);
  online = true;
  const [recovered] = await PlaylistService.refresh();
  expect(parental.protects(liveParentalRequest(recovered))).toBe(true);
  expect(storage.getReminders()[0].channelKey).toBe('xc:a:101');
  expect(storage.liveChannelKeys().pending).toBeUndefined();
});

it('keeps the original lock and reminder during a partial load after a password change', async () => {
  const manual = { id: 'm', name: 'Manual', url: 'http://host/list' };
  const account = accounts[0];
  const key = fnv1a('http://host/panel/live/a/old/101.ts');
  localStorage.setItem('iptv_playlists', JSON.stringify([account, manual]));
  localStorage.setItem('iptv_reminders', JSON.stringify([{ channelKey: key, playlistIds: ['a'],
    channelName: 'Alpha', title: 'Show', startMs: 5000, stopMs: 6000 }]));
  let failed = true;
  vi.stubGlobal('fetch', async (request: string) => {
    if (request === manual.url) return new Response(failed ? '' : '#EXTM3U\n#EXTINF:-1,Bravo\nhttp://edge/b',
      { status: failed ? 503 : 200 });
    return new Response(request.includes('get.php')
      ? '#EXTM3U\n#EXTINF:-1,Alpha\nhttp://host/panel/live/a/new/101.m3u8' : '[{"stream_id":101}]');
  });
  const storage = await boot();
  const { PlaylistService } = await import('./playlist-service');
  const { ReminderService } = await import('./reminder-service');
  const { ParentalControlService: parental, liveParentalRequest } = await import('./parental-control');
  storage.setParentalControl({ ...parental.snapshot(), enabled: true, approvedSources: ['live|a', 'live|m'],
    pin: { algorithm: 'sha256', salt: 's1', digest: 'd1' }, itemRules: { ['live-channel|' + key]: 'protect' } });
  parental.reload();
  storage.setPlaylists([{ ...account, xtream: { ...account.xtream, password: 'new' } }, manual]);
  const [row] = await PlaylistService.load();
  ReminderService.prune(1000);
  await storage.flush();
  expect(PlaylistService.hasFailedSource(['m'])).toBe(true);
  expect(parental.protects(liveParentalRequest(row))).toBe(true);
  expect(storage.getReminders()[0]?.channelKey).toBe(key);
  expect(ReminderService.has('xc:a:101', 5000)).toBe(true);
  failed = false;
  const [recovered] = await PlaylistService.refresh();
  expect(parental.protects(liveParentalRequest(recovered))).toBe(true);
  expect(storage.getReminders()[0]?.channelKey).toBe('xc:a:101');
});

it('leaves a disabled manual source its shared favorite and lock across restart', async () => {
  const manual = { id: 'm', name: 'Manual', url: 'http://host/list', enabled: false };
  const url = 'http://edge/a';
  const key = fnv1a(url);
  localStorage.setItem('iptv_playlists', JSON.stringify([accounts[0], manual]));
  localStorage.setItem('iptv_favorites', JSON.stringify([key]));
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('player_api.php')
    ? JSON.stringify([{ stream_id: 101, direct_source: url }]) : '#EXTM3U\n#EXTINF:-1,Alpha\n' + url));
  const storage = await boot();
  const { ParentalControlService: parental } = await import('./parental-control');
  storage.setParentalControl({ ...parental.snapshot(), enabled: true, approvedSources: ['live|a', 'live|m'],
    pin: { algorithm: 'sha256', salt: 's1', digest: 'd1' }, itemRules: { ['live-channel|' + key]: 'protect' } });
  parental.reload();
  const { PlaylistService } = await import('./playlist-service');
  await PlaylistService.load();
  await storage.flush();
  expect(storage.getFavorites()).toEqual([key]);
  const next = await boot();
  next.setPlaylists([{ ...accounts[0], enabled: false }, { ...manual, enabled: true }]);
  const { PlaylistService: fresh } = await import('./playlist-service');
  const { ParentalControlService: rules, liveParentalRequest } = await import('./parental-control');
  rules.reload();
  const [row] = await fresh.load();
  expect(fresh.getByGroup('builtin:favorites')).toEqual([row]);
  expect(rules.protects(liveParentalRequest(row))).toBe(true);
});

it.each([true, false])('replays concurrent favorites after a real migration abort (remove=%s)', async remove => {
  localStorage.setItem('iptv_playlists', JSON.stringify(accounts));
  localStorage.setItem('iptv_favorites', JSON.stringify([old]));
  const storage = await boot();
  await storage.flush();
  const put = IDBObjectStore.prototype.put;
  const fail = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore, value: { key: string },
  ) {
    if (value.key === 'xtream-live-keys') throw new Error('marker aborted');
    return put.call(this, value);
  });
  const moves = new Map([[old, 'xc:b:101']]);
  try {
    const migration = storage.migrateLiveChannels(moves, {});
    storage.toggleFavorite('22222222');
    if (remove) storage.toggleFavorite(old);
    await expect(migration).rejects.toThrow('marker aborted');
  } finally {
    fail.mockRestore();
  }
  const expected = remove ? ['22222222'] : ['22222222', old].sort();
  expect(storage.getFavorites().sort()).toEqual(expected);
  const next = await boot();
  expect(next.getFavorites().sort()).toEqual(expected);
  await next.migrateLiveChannels(moves, {});
  expect((await boot()).getFavorites().sort()).toEqual(remove ? ['22222222'] : ['22222222', 'xc:b:101']);
});

it('finishes a committed migration even if the following favorite edit fails', async () => {
  const storage = await boot();
  storage.setFavorites([old]);
  storage.setReminders([{ channelKey: old, channelName: 'Alpha', title: 'Show', startMs: 1000, stopMs: 2000 }]);
  await storage.flush();
  const notify = vi.fn();
  const migrated = vi.fn();
  storage.setWriteFailureHandler(notify);
  storage.setMigratedReminderHandler(migrated);
  const put = IDBObjectStore.prototype.put;
  const fail = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore, value: { key: string },
  ) {
    if (value.key === 'favorite:22222222') throw new Error('edit failed');
    return put.call(this, value);
  });
  try {
    const migration = storage.migrateLiveChannels(new Map([[old, 'xc:b:101']]), {});
    storage.toggleFavorite('22222222');
    await migration;
    expect(migrated).toHaveBeenCalledOnce();
    expect(storage.migratedAlarmKey(old)).toBe('xc:b:101');
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
  } finally {
    fail.mockRestore();
  }
  await storage.flush();
  const next = await boot();
  expect(next.getFavorites().sort()).toEqual(['22222222', 'xc:b:101']);
  expect(next.getReminders()[0].channelKey).toBe('xc:b:101');
});

it('does not restore consumed keys when another account is removed during migration', async () => {
  localStorage.setItem('iptv_playlists', JSON.stringify(accounts));
  localStorage.setItem('iptv_favorites', JSON.stringify([old]));
  const storage = await boot();
  const migration = storage.migrateLiveChannels(new Map([[old, 'xc:b:101']]), {});
  storage.setPlaylists([accounts[1]]);
  await migration;
  await storage.flush();
  expect(storage.liveChannelKeys()).toEqual({});
  const next = await boot();
  expect(next.liveChannelKeys()).toEqual({});
  expect(next.getFavorites()).toEqual(['xc:b:101']);
});

it('uses read-only matches when IndexedDB is unavailable and migrates on recovery', async () => {
  localStorage.setItem('iptv_playlists', JSON.stringify([accounts[1]]));
  localStorage.setItem('iptv_favorites', JSON.stringify([old]));
  localStorage.setItem('iptv_reminders', JSON.stringify([{ channelKey: old, channelName: 'Alpha',
    title: 'Show', startMs: 1000, stopMs: 2000 }]));
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('get.php')
    ? '#EXTM3U\n#EXTINF:-1,Alpha\nhttp://host/panel/live/b/old/101.m3u8?profile=hd' : '[{"stream_id":101}]'));
  vi.resetModules();
  const db = await import('./idb-database');
  const unavailable = vi.spyOn(db, 'openPersistenceDb').mockResolvedValue(null);
  try {
    const { StorageService } = await import('./storage-service');
    await StorageService.init();
    const { PlaylistService } = await import('./playlist-service');
    const rows = await PlaylistService.load();
    expect(PlaylistService.getByGroup('builtin:favorites')).toEqual(rows);
    expect(StorageService.getFavorites()).toEqual([old]);
    expect(StorageService.getReminders()[0].channelKey).toBe(old);
    expect(StorageService.liveChannelKeys().pending?.keys).toContain(old);
  } finally {
    unavailable.mockRestore();
  }
  const next = await boot();
  const { PlaylistService } = await import('./playlist-service');
  await PlaylistService.load();
  expect(next.getFavorites()).toEqual(['xc:b:101']);
  expect(next.getReminders()[0].channelKey).toBe('xc:b:101');
});

it('does not overwrite a concurrent favorite edit or revive its old key on restart', async () => {
  const storage = await boot();
  storage.setFavorites([old]);
  const migration = storage.migrateLiveChannels(new Map([[old, 'xc:a:101']]), {});
  expect(storage.getFavorites()).toEqual([old]);
  storage.toggleFavorite('22222222');
  expect(storage.getFavorites()).toEqual([old, '22222222']);
  await migration;
  await storage.flush();
  expect(storage.getFavorites().sort()).toEqual(['22222222', 'xc:a:101']);
  expect((await boot()).getFavorites().sort()).toEqual(['22222222', 'xc:a:101']);
});

it.each([true, false])('waits for the owning account before resolving an old alarm (catalog available: %s)', async available => {
  const url = 'http://edge/a';
  const key = fnv1a(url);
  localStorage.setItem('iptv_playlists', JSON.stringify(accounts));
  localStorage.setItem('iptv_reminders', JSON.stringify([{ channelKey: key, playlistIds: ['b'],
    channelName: 'Alpha', title: 'Show', startMs: 5000, stopMs: 6000 }]));
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('get.php')
    ? '#EXTM3U\n#EXTINF:-1,Alpha\n' + url : available ? JSON.stringify([{ stream_id: 101, direct_source: url }]) : '{}'));
  const storage = await boot();
  const { PlaylistService } = await import('./playlist-service');
  const { ReminderService } = await import('./reminder-service');
  await PlaylistService.load();
  ReminderService.prune(5100);
  expect(ReminderService.dueNow(5100)).toEqual([]);
  expect(storage.getReminders()[0].channelKey).toBe(key);
  expect(ReminderService.resolveLaunchChannel({ reminderChannelKey: key })).toBe(-1);
  expect(ReminderService.has('xc:a:101', 5000)).toBe(false);
  storage.setSelectedXtreamAccountId('b');
  available = true;
  await PlaylistService.refresh();
  await storage.flush();
  expect(storage.getReminders()[0].channelKey).toBe('xc:b:101');
  expect(ReminderService.dueNow(5100)).toHaveLength(1);
  expect(ReminderService.resolveLaunchChannel({ reminderChannelKey: key })).toBe(0);
});

it.each(['stream_id', 'stream'])('keeps a portal query lock and reminder across upgrade and restart (%s)', async param => {
  const url = 'http://host/panel/play?' + param + '=101';
  const key = fnv1a(url);
  localStorage.setItem('iptv_playlists', JSON.stringify([accounts[0]]));
  localStorage.setItem('iptv_reminders', JSON.stringify([{ channelKey: key, playlistIds: ['a'],
    channelName: 'Alpha', title: 'Show', startMs: 5000, stopMs: 6000 }]));
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('get.php')
    ? '#EXTM3U\n#EXTINF:-1,Alpha\n' + url : '[{"stream_id":101}]'));
  for (const first of [true, false]) {
    const storage = await boot();
    const { PlaylistService } = await import('./playlist-service');
    const { ReminderService } = await import('./reminder-service');
    const { ParentalControlService: parental, liveParentalRequest } = await import('./parental-control');
    if (first) storage.setParentalControl({ ...parental.snapshot(), enabled: true, approvedSources: ['live|a'],
      pin: { algorithm: 'sha256', salt: 's1', digest: 'd1' }, itemRules: { ['live-channel|' + key]: 'protect' } });
    parental.reload();
    const [row] = await PlaylistService.load();
    ReminderService.prune(1000);
    await storage.flush();
    expect(parental.protects(liveParentalRequest(row))).toBe(true);
    expect(storage.getReminders()[0]?.channelKey).toBe('xc:a:101');
    expect(ReminderService.has('xc:a:101', 5000)).toBe(true);
  }
});

it.each(['http://edge/panel/play?stream_id=101', 'http://host/panel2/play?stream_id=101',
  'http://host/panel/play?stream_id=102'])('does not claim an unrelated query route %s', url => {
  const keys = new Set([fnv1a(url)]);
  const account = initialLiveKeys([accounts[0]], keys).pending!.accounts[0];
  expect(originalKeys({ url, liveStreamId: '101' } as Channel, '101', account, keys)).toEqual([]);
});

it('keeps a newer stable lock when an old favorite finally matches', async () => {
  localStorage.setItem('iptv_playlists', JSON.stringify([accounts[0]]));
  const oldKey = fnv1a('http://edge/a');
  localStorage.setItem('iptv_favorites', JSON.stringify([oldKey]));
  let url = 'http://edge/b';
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('get.php')
    ? '#EXTM3U\n#EXTINF:-1,Alpha\n' + url
    : JSON.stringify([{ stream_id: 101, direct_source: url }])));
  const storage = await boot();
  const { PlaylistService } = await import('./playlist-service');
  const { ParentalControlService: parental, liveParentalRequest } = await import('./parental-control');
  const { channelKey } = await import('../utils/channel');
  storage.setParentalControl({ ...parental.snapshot(), enabled: true, approvedSources: ['live|a'],
    pin: { algorithm: 'sha256', salt: 's1', digest: 'd1' } });
  parental.reload();
  const [first] = await PlaylistService.refresh();
  parental.setItemRule(liveParentalRequest(first).target, 'protect');
  url = 'http://edge/a';
  const [next] = await PlaylistService.refresh();
  await storage.flush();
  expect(parental.protects(liveParentalRequest(next))).toBe(true);
  expect(channelKey(next)).toBe('xc:a:101');
  const restored = await boot();
  expect(restored.getFavorites()).toEqual(['xc:a:101']);
  expect(restored.getParentalControl()?.itemRules['live-channel|xc%3Aa%3A101']).toBe('protect');
});

it('does not resolve an ambiguous legacy alarm during an outage', async () => {
  localStorage.setItem('iptv_playlists', JSON.stringify([accounts[0]]));
  const reminderChannelKey = fnv1a('http://edge/a');
  localStorage.setItem('iptv_favorites', JSON.stringify([reminderChannelKey]));
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('get.php')
    ? '#EXTM3U\n#EXTINF:-1,Alpha\nhttp://edge/a?token=1\n#EXTINF:-1,Bravo\nhttp://edge/a?token=2' : '{}'));
  await boot();
  const { PlaylistService } = await import('./playlist-service');
  const { ReminderService } = await import('./reminder-service');
  await PlaylistService.load();
  expect(ReminderService.resolveLaunchChannel({ reminderChannelKey })).toBe(-1);
});

it('uses the last confirmed list across refresh and restart without saving an outage snapshot', async () => {
  localStorage.setItem('iptv_playlists', JSON.stringify([accounts[0]]));
  let online = true;
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('get.php')
    ? '#EXTM3U\n#EXTINF:-1,Alpha\n' + (online ? 'http://edge/a' : 'http://edge/b')
    : online ? JSON.stringify([{ stream_id: 101, direct_source: 'http://edge/a' }]) : '{}'));
  const storage = await boot();
  const { PlaylistService } = await import('./playlist-service');
  const { flushCacheWrites } = await import('./idb-cache');
  await PlaylistService.load();
  await flushCacheWrites();
  storage.setAspectRatio('xc:a:101', 'zoom');
  storage.setFavorites(['xc:a:101']);
  await storage.flush();
  online = false;
  expect((await PlaylistService.refresh())[0].url).toBe('http://edge/a');
  const next = await boot();
  const { PlaylistService: fresh } = await import('./playlist-service');
  const { channelKey } = await import('../utils/channel');
  const [row] = await fresh.load();
  expect(row.url).toBe('http://edge/a');
  expect(next.getAspectRatio(channelKey(row))).toBe('zoom');
  expect(fresh.getByGroup('builtin:favorites')).toEqual([row]);
});

// The account's channel, a favorite under its old address, and a playlist beside it.
function seedPlaylists(favorite: string, manual?: object): string {
  const url = 'http://host/panel/live/a/old/101.ts';
  localStorage.setItem('iptv_playlists', JSON.stringify([accounts[0],
    ...(manual ? [{ id: 'm', name: 'Manual', url: 'http://host/list', ...manual }] : [])]));
  localStorage.setItem('iptv_favorites', JSON.stringify([favorite || fnv1a(url)]));
  return url;
}

// A start that reads the stored list, with how many channels it shows as it goes.
async function startFromCache() {
  await (await import('./storage-service')).StorageService.flush();
  const storage = await boot();
  vi.stubGlobal('fetch', async () => { throw new TypeError('Failed to fetch'); });
  const { PlaylistService } = await import('./playlist-service');
  const shown: number[] = [];
  await PlaylistService.load(undefined, { onChannels: () => { shown.push(PlaylistService.channels.length); } });
  return { storage, shown, favorites: PlaylistService.getByGroup('builtin:favorites').map(ch => ch.name) };
}

it.each([false, true])('keeps a removed account out of a running refresh (matching key: %s)', async match => {
  const url = seedPlaylists('11111111');
  localStorage.setItem('iptv_playlists', JSON.stringify(accounts));
  if (match) localStorage.setItem('iptv_favorites', JSON.stringify([fnv1a(url), '11111111']));
  const storage = await boot();
  const { PlaylistService } = await import('./playlist-service');
  expect(storage.liveChannelKeys().pending?.accounts.map(item => item.id)).toEqual(['a', 'b']);
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  vi.stubGlobal('fetch', async (request: string) => {
    await waiting;
    return new Response(request.includes('player_api.php')
      ? '[{"stream_id":101}]' : '#EXTM3U\n#EXTINF:-1,Alpha\n' + url);
  });
  const refresh = PlaylistService.refresh(undefined, { preserveOnFailure: true });
  storage.setPlaylists([accounts[0]]);
  expect(storage.liveChannelKeys().pending?.accounts.map(item => item.id)).toEqual(['a']);
  resume();
  const rows = await refresh;
  expect(rows.map(row => row.name)).toEqual(['Alpha']);
  if (match) expect(PlaylistService.getByGroup('builtin:favorites')).toEqual(rows);
  await storage.flush();
  const next = await boot();
  expect(next.getPlaylists().map(item => item.id)).toEqual(['a']);
  expect(next.liveChannelKeys().pending?.accounts.map(item => item.id)).toEqual(['a']);
});

it.each([false, true])('retries a key once a conflicting reminder expires (other match: %s)', async other => {
  const url = seedPlaylists('');
  const key = fnv1a(url);
  const second = fnv1a(url.replace('101', '102'));
  if (other) localStorage.setItem('iptv_favorites', JSON.stringify([key, second]));
  localStorage.setItem('iptv_reminders', JSON.stringify([{ channelKey: key, playlistIds: ['b'],
    channelName: 'Channel 3', title: 'Show', startMs: 5000, stopMs: 6000 }]));
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('player_api.php')
    ? '[{"stream_id":101},{"stream_id":102}]'
    : '#EXTM3U\n#EXTINF:-1,Alpha\n' + url + '\n#EXTINF:-1,Bravo\n' + url.replace('101', '102')));
  const storage = await boot();
  const { PlaylistService } = await import('./playlist-service');
  const { ReminderService } = await import('./reminder-service');
  await PlaylistService.refresh(undefined, { preserveOnFailure: true });
  expect(storage.liveChannelKeys().pending?.keys).toEqual([key]);
  expect(storage.getReminders()).toHaveLength(1);
  if (other) expect(storage.getFavorites()).toContain('xc:a:102');
  expect(storage.liveChannelKeys().pending?.accounts[0].checkedAt).toBeUndefined();
  ReminderService.prune(6000);
  expect(storage.getReminders()).toHaveLength(0);
  const { favorites } = await startFromCache();
  expect(favorites).toContain('Alpha');
});

it('invalidates an earlier check when a changed list reuses its cache timestamp', async () => {
  const url = seedPlaylists('');
  localStorage.setItem('iptv_reminders', JSON.stringify([{ channelKey: fnv1a(url), playlistIds: ['b'],
    channelName: 'Bravo', title: 'Show', startMs: 5000, stopMs: 6000 }]));
  let id = 102;
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('player_api.php')
    ? JSON.stringify([{ stream_id: id }]) : '#EXTM3U\n#EXTINF:-1,Alpha\n' + url.replace('101', String(id))));
  const storage = await boot();
  const { PlaylistService } = await import('./playlist-service');
  const { ReminderService } = await import('./reminder-service');
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    await PlaylistService.refresh();
    expect(storage.liveChannelKeys().pending?.accounts[0].checkedAt).toBe(now);
    id = 101;
    await PlaylistService.refresh();
  } finally {
    clock.mockRestore();
  }
  ReminderService.prune(6000);
  expect((await startFromCache()).favorites).toEqual(['Alpha']);
});

it('shows a stored list as it is read once a refresh has matched the old keys', async () => {
  // The channel of this favorite is gone, so its key waits on.
  const url = seedPlaylists('11111111');
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('player_api.php')
    ? '[{"stream_id":101}]' : '#EXTM3U\n#EXTINF:-1,Alpha\n' + url));
  await boot();
  await (await import('./playlist-service')).PlaylistService.refresh();
  const { storage, shown } = await startFromCache();
  expect(storage.liveChannelKeys().pending?.keys).toEqual(['11111111']);
  // The first chunk shows its rows at once, not when the whole list is read.
  expect(shown).toEqual([0, 1]);
});

it.each(['is turned off', 'does not answer', 'lists the channel too'])('finds an old favorite at the next start while a manual playlist %s', async state => {
  const url = seedPlaylists('', { enabled: state !== 'is turned off' });
  vi.stubGlobal('fetch', async (request: string) => {
    if (request.includes('player_api.php')) return new Response('[{"stream_id":101}]');
    if (request.includes('get.php')) return new Response('#EXTM3U\n#EXTINF:-1,Alpha\n' + url);
    if (state === 'does not answer') throw new TypeError('Failed to fetch');
    return new Response('#EXTM3U\n#EXTINF:-1,Alpha\n' + url);
  });
  await boot();
  await (await import('./playlist-service')).PlaylistService.refresh(undefined, { preserveOnFailure: true });
  const { storage, favorites } = await startFromCache();
  expect(storage.liveChannelKeys().pending?.keys).toEqual([fnv1a(url)]);
  expect(favorites).toEqual(['Alpha']);
});

it('does not resume from a different format after clearing playback progress', async () => {
  const storage = await boot();
  const point = { channelKey: '11111111', position: 600, duration: 1800, updatedAt: 1000 };
  storage.setChannelResume(point);
  storage.setChannelResume({ ...point, channelKey: '22222222' });
  await storage.migrateLiveChannels(new Map([['11111111', 'xc:x:101'], ['22222222', 'xc:x:101']]), {});
  expect(storage.getChannelResume('xc:x:101')?.position).toBe(600);
  storage.setChannelResume({ ...point, channelKey: 'xc:x:101', position: 0 });
  await storage.flush();
  expect((await boot()).getChannelResume('xc:x:101')).toBeNull();
});

it('resets all copies of a preference and leaves unrelated fields intact after a restart', async () => {
  const storage = await boot();
  storage.setSubtitleOffset('11111111', 4);
  storage.setSubtitleOffset('22222222', 2);
  for (const key of ['11111111', '22222222']) {
    storage.setAspectRatio(key, 'zoom');
    storage.setQualityOverride(key, 'auto');
  }
  storage.setAudioPref('22222222', { name: 'Track 1', lang: 'l1' });
  await storage.migrateLiveChannels(new Map([['11111111', 'xc:x:101'], ['22222222', 'xc:x:101']]), {});
  storage.setSubtitleOffset('xc:x:101', 0);
  storage.setAspectRatio('xc:x:101', 'auto');
  storage.setQualityOverride('xc:x:101', null);
  await storage.flush();
  const next = await boot();
  expect(next.getSubtitleOffset('xc:x:101')).toBe(0);
  expect(next.getAspectRatio('xc:x:101')).toBe('auto');
  expect(next.getQualityOverride('xc:x:101')).toBeNull();
  expect(next.getAudioPref('xc:x:101')?.name).toBe('Track 1');
});

it('moves preferences and removes the old records instead of retaining aliases', async () => {
  const storage = await boot();
  storage.setAudioPref('22222222', { name: 'Track 1', lang: 'l1' });
  storage.setSubtitleOffset('22222222', 2);
  await storage.migrateLiveChannels(new Map([['22222222', 'xc:x:101']]), {});
  await storage.flush();
  expect(storage.getAudioPref('xc:x:101')?.name).toBe('Track 1');
  expect(storage.getSubtitleOffset('xc:x:101')).toBe(2);
  expect(storage.getAudioPref('22222222')).toBeNull();
  expect(storage.getSubtitleOffset('22222222')).toBe(0);
});

type Storage = Awaited<ReturnType<typeof boot>>;
const own = 'xc:x:101';
const legacy = '11111111';
const lookup = {
  oldKeysOf: (key: string) => key === own ? [legacy] : [],
  recordKeyOf: (key: string) => key === legacy ? own : key,
};
const program = { start: Date.now() - 3600_000, title: 'Program 1' };

function saveRecords(storage: Storage, key: string, n: number, aspect: AspectRatio): void {
  storage.setAudioPref(key, { name: `Track ${n}`, lang: 'l1' });
  storage.setSubtitlePref(key, { off: false, name: `Track ${n}`, lang: 'l2' });
  storage.setSubtitleOffset(key, n);
  storage.setAspectRatio(key, aspect);
  storage.setQualityOverride(key, { height: 100 * n, bandwidth: 1000 });
  storage.setChannelResume({ channelKey: key, position: 100 * n, duration: 3600, updatedAt: n });
  storage.setCatchupProgress({ channelKey: key, progStart: program.start, progEnd: program.start + 1800_000,
    title: program.title, position: 100 * n, duration: 1800, updatedAt: n, completed: false }, 7);
  storage.touchRecentlyWatchedLive(key, n);
}

function readRecords(storage: Storage, key: string) {
  return {
    audio: storage.getAudioPref(key)?.name, subtitle: storage.getSubtitlePref(key)?.name,
    offset: storage.getSubtitleOffset(key), aspect: storage.getAspectRatio(key),
    quality: storage.getQualityOverride(key), resume: storage.getChannelResume(key)?.position,
    places: storage.getCatchupProgressList(key).map(entry => entry.position),
    place: storage.getCatchupProgress(key, program.start)?.position,
  };
}

const saved = (n: number, aspect: AspectRatio) => ({ audio: `Track ${n}`, subtitle: `Track ${n}`, offset: n, aspect,
  quality: { height: 100 * n, bandwidth: 1000 }, resume: 100 * n, places: [100 * n], place: 100 * n });

it.each([true, false])('reads a record under its old key, writes only the own one and clears both (IndexedDB: %s)', async available => {
  const start = async () => {
    vi.resetModules();
    if (!available) vi.spyOn(await import('./idb-database'), 'openPersistenceDb').mockResolvedValue(null);
    const { StorageService: storage } = await import('./storage-service');
    await storage.init();
    storage.setLiveRecordLookup(lookup);
    return storage;
  };
  onTestFinished(() => { vi.restoreAllMocks(); });
  const storage = await start();
  saveRecords(storage, legacy, 1, 'zoom');
  expect(readRecords(storage, own)).toEqual(saved(1, 'zoom'));
  expect(storage.getRecentlyWatchedLive()).toEqual([{ channelKey: legacy, updatedAt: 1 }]);

  saveRecords(storage, own, 2, '4x3');
  expect(readRecords(storage, own)).toEqual(saved(2, '4x3'));
  expect(readRecords(storage, legacy)).toEqual(saved(1, 'zoom'));
  expect(storage.getRecentlyWatchedLive()).toEqual([{ channelKey: own, updatedAt: 2 }]);
  expect(storage.getAllCatchupProgress().map(entry => entry.channelKey)).toEqual([own]);
  // The old entries stay for a playlist that shares the key, also once it is watched again.
  storage.touchRecentlyWatchedLive(own, 2);
  storage.setLiveRecordLookup({ oldKeysOf: () => [], recordKeyOf: key => key });
  expect(storage.getRecentlyWatchedLive().map(entry => entry.channelKey)).toEqual([own, legacy]);
  expect(storage.getAllCatchupProgress().map(entry => entry.channelKey)).toEqual([own, legacy]);
  storage.setLiveRecordLookup(lookup);

  storage.setSubtitleOffset(own, 0);
  storage.setAspectRatio(own, 'auto');
  storage.setQualityOverride(own, null);
  storage.setChannelResume({ channelKey: own, position: 0, duration: 3600, updatedAt: 3 });
  storage.clearCatchupProgress(own, program);
  await storage.flush();
  const next = await start();
  for (const key of [own, legacy]) {
    expect(readRecords(next, key)).toMatchObject({ offset: 0, aspect: 'auto', quality: null, resume: undefined, places: [] });
  }
});

it('drops a place under the old key too when the program starts over', async () => {
  const storage = await boot();
  storage.setLiveRecordLookup(lookup);
  saveRecords(storage, legacy, 1, 'zoom');
  storage.setCatchupProgress({ channelKey: own, progStart: program.start, progEnd: program.start + 1800_000,
    title: program.title, position: 0, duration: 1800, updatedAt: 2, completed: false }, 7);
  await storage.flush();
  expect((await boot()).getAllCatchupProgress()).toEqual([]);
});

it('keeps a place under the old key when a later one is past the shorter archive of its own', async () => {
  const storage = await boot();
  storage.setLiveRecordLookup(lookup);
  const stop = Date.now() - 25 * 3600_000;
  const place = { progStart: stop - 3600_000, progEnd: stop, position: 600, duration: 3600, updatedAt: 1, completed: false };
  storage.setCatchupProgress({ ...place, channelKey: legacy }, 7);
  storage.setCatchupProgress({ ...place, channelKey: own, position: 900 }, 1);
  expect(storage.getAllCatchupProgress().map(entry => entry.position)).toEqual([600]);
  await storage.flush();
});

it.each(['visible', 'locked', 'hidden group'])('leaves a separate row its records (%s)', async state => {
  const url = 'http://host/panel/live/a/old/101.ts';
  // One playlist shares the account's row, the other names its own user agent and so has a row of its own.
  localStorage.setItem('iptv_playlists', JSON.stringify([accounts[0],
    { id: 'm1', name: 'Manual 1', url: 'http://host/list1' }, { id: 'm2', name: 'Manual 2', url: 'http://host/list2' }]));
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('player_api.php')
    ? '[{"stream_id":101}]' : '#EXTM3U\n#EXTINF:-1 ' + (request.includes('list2')
      ? 'group-title="G2",Bravo\n#EXTVLCOPT:http-user-agent=X\n' : 'group-title="G1",Alpha\n') + url));
  const storage = await boot();
  const { PlaylistService } = await import('./playlist-service');
  const { RecentlyWatchedService } = await import('./recently-watched');
  storage.setLiveRecordLookup(PlaylistService);
  await PlaylistService.refresh();
  storage.touchRecentlyWatchedLive(fnv1a(url), 1);
  storage.touchRecentlyWatchedLive('xc:a:101', 2);
  expect(PlaylistService.channels.map(ch => ch.name)).toEqual(['Alpha', 'Bravo']);
  expect(RecentlyWatchedService.getItems('m2').map(item => item.channel.name)).toEqual(['Bravo']);
  storage.setAspectRatio(fnv1a(url), 'zoom');
  storage.setFavorites([fnv1a(url)]);
  const { ChannelCustomizationService: custom } = await import('./channel-customization');
  custom.setEpgChannel(fnv1a(url), 'guide1');
  if (state === 'locked') {
    const { ParentalControlService: parental } = await import('./parental-control');
    storage.setParentalControl({ ...parental.snapshot(), enabled: true, approvedSources: ['live|a', 'live|m1'],
      concealMode: 'hide-locked', pin: { algorithm: 'sha256', salt: 's1', digest: 'd1' } });
    parental.reload();
  } else if (state === 'hidden group') {
    (await import('./channel-customization')).ChannelCustomizationService.toggleGroupHidden('G2');
  }
  PlaylistService.applyCustomization();
  if (state !== 'visible') expect(PlaylistService.channels.map(ch => ch.name)).toEqual(['Alpha']);
  expect(RecentlyWatchedService.getItems().map(item => item.channel.name))
    .toEqual(state === 'visible' ? ['Alpha', 'Bravo'] : ['Alpha']);
  expect.soft(storage.getAspectRatio('xc:a:101')).toBe('auto');
  expect.soft(PlaylistService.getByGroup('builtin:favorites').map(row => row.name))
    .toEqual(state === 'visible' ? ['Bravo'] : []);
  expect.soft(custom.overrideFor('xc:a:101')).toBeNull();
  custom.setEpgChannel('xc:a:101', '');
  expect.soft(custom.overrideFor(fnv1a(url))?.epgChannelId).toBe('guide1');
  storage.setAspectRatio('xc:a:101', 'auto');
  expect(storage.getAspectRatio(fnv1a(url))).toBe('zoom');
  await storage.flush();
});

const disabled = { id: 'm', name: 'Manual', url: 'http://host/list', enabled: false };
const liveUrl = 'http://host/panel/live/a/old/101.ts';
const stable = 'xc:a:101';

async function loadRecords() {
  const storage = await boot();
  const { PlaylistService: list } = await import('./playlist-service');
  storage.setLiveRecordLookup(list);
  await list.refresh();
  return { storage, list };
}

it.each(['account', 'token'])('does not borrow or clear an ambiguous direct address (%s)', async state => {
  const foreign = 'http://host/panel/live/b/old/999.ts';
  const urls = state === 'account' ? [foreign] : ['http://edge/a?token=1', 'http://edge/a?token=2'];
  const key = fnv1a(state === 'account' ? foreign : 'http://edge/a');
  localStorage.setItem('iptv_playlists', JSON.stringify([...accounts, disabled]));
  localStorage.setItem('iptv_favorites', JSON.stringify([key]));
  localStorage.setItem('iptv_aspect_ratios', JSON.stringify({ [key]: 'zoom' }));
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('player_api.php')
    ? JSON.stringify(urls.map((direct_source, i) => ({ stream_id: 101 + i, direct_source })))
    : '#EXTM3U\n' + urls.map((url, i) => '#EXTINF:-1,Channel ' + i + '\n' + url).join('\n')));
  const { storage, list } = await loadRecords();
  const { channelKey, favoriteKey } = await import('../utils/channel-identity');
  expect(list.channels.map(channelKey)).toEqual(urls.map((_, i) => 'xc:a:' + (101 + i)));
  const { ChannelCustomizationService: custom } = await import('./channel-customization');
  const { toggleChannelFavorite } = await import('./channel-favorites');
  custom.setEpgChannel(key, 'guide1');
  list.applyCustomization();
  expect.soft(custom.overrideFor(stable)).toBeNull();
  custom.setEpgChannel(stable, '');
  expect.soft(custom.overrideFor(key)?.epgChannelId).toBe('guide1');
  expect.soft(list.getByGroup('builtin:favorites')).toEqual([]);
  expect.soft(favoriteKey(list.channels[0], storage.getFavorites())).toBe(stable);
  toggleChannelFavorite(list.channels[0]);
  expect.soft(storage.getFavorites()).toContain(stable);
  toggleChannelFavorite(list.channels[0]);
  expect.soft(storage.getFavorites()).toEqual([key]);
  for (const ch of list.channels) expect.soft(storage.getAspectRatio(channelKey(ch))).toBe('auto');
  saveRecords(storage, key, 1, 'zoom');
  const { RecentlyWatchedService } = await import('./recently-watched');
  expect.soft(RecentlyWatchedService.getItems()).toEqual([]);
  expect.soft(storage.getCatchupProgress(key, program.start)?.position).toBe(100);
  const { buildCompanionState } = await import('./companion/companion-state');
  const stateOnPhone = buildCompanionState({
    section: () => null, playing: () => null, audioTracks: () => [], subtitleTracks: () => [],
    hasCatalog: () => false, aiReady: () => false,
  });
  expect.soft(stateOnPhone.recent).toEqual([]);
  expect.soft(stateOnPhone.favorites).toEqual([]);
  storage.setAspectRatio(stable, 'auto');
  await storage.flush();
  expect((await boot()).getAspectRatio(key)).toBe('zoom');
});

it.each(['all', 'filtered', 'cached'])('reserves shared TS addresses against HLS aliases (%s)', async mode => {
  const stem = 'http://edge/live/u/p/999';
  const urls = ['.ts?token=1', '.ts?token=2', '.m3u8'].map(suffix => stem + suffix);
  const key = fnv1a(stem + '.ts');
  const account = mode === 'all' ? accounts[0] : { ...accounts[0], xtream: {
    ...accounts[0].xtream, liveCategories: { mode: 'include', ids: ['2'] },
  } };
  localStorage.setItem('iptv_playlists', JSON.stringify(mode === 'cached' ? [account, disabled] : [account]));
  localStorage.setItem('iptv_aspect_ratios', JSON.stringify({ [key]: 'zoom' }));
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('player_api.php')
    ? JSON.stringify(urls.map((direct_source, i) => ({ stream_id: 101 + i, direct_source, category_id: i === 2 ? '2' : '1' })))
    : '#EXTM3U\n' + urls.map((url, i) => '#EXTINF:-1,Channel ' + i + '\n' + url).join('\n')));
  const { storage, list } = await loadRecords();
  expect(list.channels.map((await import('../utils/channel-identity')).channelKey))
    .toEqual(mode === 'all' ? [stable, 'xc:a:102', 'xc:a:103'] : ['xc:a:103']);
  expect.soft(storage.getAspectRatio('xc:a:103')).toBe('auto');
  await storage.flush();
  const next = await boot();
  expect(next.getAspectRatio(key)).toBe('zoom');
  if (mode === 'cached') {
    const { PlaylistService } = await import('./playlist-service');
    next.setLiveRecordLookup(PlaylistService);
    vi.stubGlobal('fetch', async () => { throw new Error('Offline'); });
    expect(await PlaylistService.load()).toHaveLength(1);
    expect(next.getAspectRatio('xc:a:103')).toBe('auto');
  }
});

async function formatRecords() {
  const ts = fnv1a(liveUrl);
  const hls = fnv1a(liveUrl.replace('.ts', '.m3u8'));
  localStorage.setItem('iptv_playlists', JSON.stringify([accounts[0], disabled]));
  localStorage.setItem('iptv_favorites', JSON.stringify([ts, hls]));
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('player_api.php')
    ? '[{"stream_id":101,"tv_archive":1,"tv_archive_duration":7}]'
    : '#EXTM3U\n#EXTINF:-1 catchup="default" catchup-days="7" catchup-source="http://host/replay",Alpha\n' + liveUrl));
  const { storage } = await loadRecords();
  saveRecords(storage, ts, 1, 'zoom');
  saveRecords(storage, hls, 2, '4x3');
  await storage.flush();
  return { storage, ts, hls };
}

it('lists the newer TS or HLS history once even before the first watch under the new key', async () => {
  const { storage, hls } = await formatRecords();
  const { RecentlyWatchedService } = await import('./recently-watched');
  expect(RecentlyWatchedService.getItems().map(item => item.updatedAt)).toEqual([2, 2]);
  expect(storage.getRecentlyWatchedLive().map(item => item.channelKey)).toEqual([hls]);
  expect(storage.getAllCatchupProgress().map(item => item.channelKey)).toEqual([hls]);
});

it('uses the latest progress among old keys before and after migration', async () => {
  const { storage, ts, hls } = await formatRecords();
  const before = readRecords(storage, stable);
  await storage.migrateLiveChannels(new Map([[ts, stable], [hls, stable]]), {});
  for (const record of [readRecords(storage, stable), before]) {
    expect(record).toMatchObject({ resume: 200, place: 200, places: [200] });
  }
});

it('preserves distinct programs through migration, restart, offset edits and clearing', async () => {
  const { storage, ts, hls } = await formatRecords();
  for (const key of [ts, hls]) {
    storage.setCatchupProgress({ ...storage.getCatchupProgress(key, program.start)!, catchupId: 'p1' }, 7);
  }
  storage.setCatchupProgress({ channelKey: stable, progStart: program.start, progEnd: program.start + 1800_000,
    title: 'Program 2', catchupId: 'p2', duration: 1800, updatedAt: 3, position: 1800, completed: true }, 7);
  await storage.flush();
  await storage.migrateLiveChannels(new Map([[ts, stable], [hls, stable]]), {});
  const { RecentlyWatchedService } = await import('./recently-watched');
  expect(RecentlyWatchedService.getItems().filter(item => item.kind === 'catchup')
    .map(item => item.progress.position)).toEqual([200]);
  const next = await boot();
  expect(next.getCatchupProgressList(stable).map(item => item.catchupId).sort()).toEqual(['p1', 'p2']);
  next.migrateCatchupEpgOffsets({}, { source: 1 }, { [stable]: 'source' });
  const entries = next.getCatchupProgressList(stable);
  expect(entries.map(item => item.progStart)).toEqual([program.start + 60000, program.start + 60000]);
  next.setCatchupProgress({ ...entries.find(item => item.catchupId === 'p1')!, position: 300, updatedAt: 4 }, 7);
  next.clearCatchupProgress(stable, { start: program.start + 60000, title: 'Program 2', catchupId: 'p2' });
  await next.flush();
  expect((await boot()).getCatchupProgressList(stable)).toMatchObject([{ catchupId: 'p1', position: 300 }]);
});

it('keeps a different program at the same time when completing or restarting a program', async () => {
  const { storage } = await formatRecords();
  const other = { channelKey: stable, progStart: program.start, progEnd: program.start + 1800_000,
    title: 'Program 2', catchupId: 'p2', duration: 1800, updatedAt: 3 };
  storage.setCatchupProgress({ ...other, position: 1800, completed: true }, 7);
  const { RecentlyWatchedService } = await import('./recently-watched');
  expect.soft(RecentlyWatchedService.getItems().filter(item => item.kind === 'catchup')
    .map(item => item.progress.title)).toEqual([program.title]);
  expect.soft(storage.getCatchupProgressList(stable).map(item => item.title)).toContain(program.title);
  storage.setCatchupProgress({ ...other, position: 0, completed: false }, 7);
  await storage.flush();
  expect(storage.getAllCatchupProgress().map(item => item.title)).toEqual([program.title]);
});

it.each(['disabled', 'offline'])('keeps a reset while a refresh drops the playing channel (manual source %s)', async state => {
  localStorage.setItem('iptv_playlists', JSON.stringify([accounts[0], { ...disabled, enabled: state === 'offline' }]));
  localStorage.setItem('iptv_aspect_ratios', JSON.stringify({ [fnv1a(liveUrl)]: 'zoom' }));
  let id = 101;
  vi.stubGlobal('fetch', async (request: string) => {
    if (request === disabled.url) throw new Error('Offline');
    return new Response(request.includes('player_api.php')
      ? JSON.stringify([{ stream_id: id }]) : '#EXTM3U\n#EXTINF:-1,Channel ' + id + '\n' + liveUrl.replace('101', String(id)));
  });
  const { storage, list } = await loadRecords();
  expect(storage.getAspectRatio(stable)).toBe('zoom');
  id = 102;
  await list.refresh(undefined, { preserveOnFailure: true });
  expect(list.channels.map(ch => ch.name)).toEqual(['Channel 102']);
  storage.setAspectRatio(stable, 'auto');
  id = 101;
  await list.refresh(undefined, { preserveOnFailure: true });
  expect(list.channels.map(ch => ch.name)).toEqual(['Channel 101']);
  expect(storage.getAspectRatio(stable)).toBe('auto');
  await storage.flush();
});

it('ignores malformed history keys without losing good entries', async () => {
  const valid = { channelKey: stable, updatedAt: 1 };
  localStorage.setItem('iptv_recently_watched_live', JSON.stringify([valid, { channelKey: 42, updatedAt: 2 }]));
  const storage = await boot();
  const { PlaylistService } = await import('./playlist-service');
  storage.setLiveRecordLookup(PlaylistService);
  expect(storage.getRecentlyWatchedLive()).toEqual([valid]);
});

it('resets a channel that plays on after its lock hid it again', async () => {
  const url = 'http://host/panel/live/a/old/101.ts';
  localStorage.setItem('iptv_playlists', JSON.stringify([accounts[0],
    { id: 'm', name: 'Manual', url: 'http://host/list', enabled: false }]));
  localStorage.setItem('iptv_aspect_ratios', JSON.stringify({ [fnv1a(url)]: 'zoom' }));
  vi.stubGlobal('fetch', async (request: string) => new Response(request.includes('player_api.php')
    ? '[{"stream_id":101}]' : '#EXTM3U\n#EXTINF:-1,Alpha\n' + url));
  const storage = await boot();
  const { ParentalControlService: parental } = await import('./parental-control');
  storage.setParentalControl({ ...parental.snapshot(), enabled: true, approvedSources: ['live|a'], concealMode: 'hide-locked',
    pin: { algorithm: 'sha256', salt: 's1', digest: 'd1' }, itemRules: { 'live-channel|xc%3Aa%3A101': 'protect' } });
  parental.reload();
  const { PlaylistService } = await import('./playlist-service');
  storage.setLiveRecordLookup(PlaylistService);
  await PlaylistService.refresh();
  expect(PlaylistService.channels).toEqual([]);
  expect(storage.getAspectRatio('xc:a:101')).toBe('zoom');
  storage.setAspectRatio('xc:a:101', 'auto');
  expect(storage.getAspectRatio(fnv1a(url))).toBe('auto');
  await storage.flush();
});

it.each(['is turned off', 'does not answer', 'lists the channel too'])('keeps a channel its own records while a manual playlist %s', async state => {
  const url = 'http://host/panel/live/a/old/101.ts';
  const key = fnv1a(url);
  const manual = { id: 'm', name: 'Manual', url: 'http://host/list', enabled: state !== 'is turned off' };
  let answers = state !== 'does not answer';
  localStorage.setItem('iptv_playlists', JSON.stringify([accounts[0], manual]));
  localStorage.setItem('iptv_aspect_ratios', JSON.stringify({ [key]: 'zoom' }));
  localStorage.setItem('iptv_recently_watched_live', JSON.stringify([{ channelKey: key, updatedAt: 1 }]));
  vi.stubGlobal('fetch', async (request: string) => {
    if (request.includes('player_api.php')) return new Response('[{"stream_id":101}]');
    if (request.includes('get.php')) return new Response('#EXTM3U\n#EXTINF:-1,Alpha\n' + url);
    if (!answers) throw new TypeError('Failed to fetch');
    return new Response('#EXTM3U\n#EXTINF:-1,Alpha\n' + (state === 'lists the channel too' ? url : 'http://host/b.ts'));
  });
  const storage = await boot();
  const { PlaylistService } = await import('./playlist-service');
  const { RecentlyWatchedService } = await import('./recently-watched');
  storage.setLiveRecordLookup(PlaylistService);
  await PlaylistService.load();
  expect(PlaylistService.oldKeysOf('xc:a:101')).toEqual([key]);
  expect(storage.getAspectRatio('xc:a:101')).toBe('zoom');
  storage.touchRecentlyWatchedLive('xc:a:101');
  expect(RecentlyWatchedService.getItems().map(item => item.channel.url)).toEqual([url]);

  // Once the move can finish, it takes along all but the playlist's own record.
  answers = true;
  storage.setPlaylists([accounts[0], { ...manual, enabled: true }]);
  await PlaylistService.refresh();
  expect(storage.getAspectRatio('xc:a:101')).toBe('zoom');
  expect(storage.getAspectRatio(key)).toBe(state === 'lists the channel too' ? 'zoom' : 'auto');
  await storage.flush();
});

it('does not offer new manual favorites or replacement accounts for matching', async () => {
  localStorage.setItem('iptv_playlists', JSON.stringify(accounts));
  localStorage.setItem('iptv_favorites', JSON.stringify(['11111111']));
  const first = await boot();
  first.toggleFavorite(old);
  first.setPlaylists([accounts[1], { ...accounts[0], id: 'c' }]);
  await first.flush();
  const snapshot = (await boot()).liveChannelKeys();
  expect(snapshot.pending?.accounts.map(a => a.id)).toEqual(['b']);
  expect(snapshot.pending?.keys).toEqual(['11111111']);
});
