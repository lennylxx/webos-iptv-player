// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import '../probes/parser-entry.ts';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CACHE_FORMAT } from '../../src/services/idb-schema.ts';
import { CATALOG_CHUNK_SIZE, CATEGORY_PAGE_THRESHOLD, catalogChunkRange, joinCatalogRecord } from '../../src/services/catalog-chunks.ts';
import { staleSearchCatalogRecords } from './after-leave.ts';
import { type BenchmarkFixtureOptions, FIXTURE_FORMATS } from '../shared/types.ts';
import { cleanupBenchmarkFixture, installBenchmarkFixture } from './storage.ts';
import { installMixedScriptSearchFixture } from '../suites/search.ts';
import { installGuideTimelineFixture } from '../suites/guide.ts';

const EPG_URL = 'http://host/benchmark-epg';
const FIXTURE = {
  scale: 60, accountId: 'acct1', epgUrl: EPG_URL, backupKey: '__backup__', ...FIXTURE_FORMATS,
};
const HOUR = 60 * 60_000;
const STORES = [
  ['epg-cache', 'url'],
  ['catalog-cache', 'key'],
  ['playlist-cache', 'key'],
  ['playback-progress', 'key'],
  ['recently-watched', 'key'],
  ['user-meta', 'key'],
  ['channel-state', 'key'],
  ['reminders', 'key'],
  ['parental-control', 'key'],
  ['search-index-cache', 'key'],
  ['channel-health-cache', 'key'],
  ['cache-meta', 'category'],
];

function openDb() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('iptv', 1);
    request.onupgradeneeded = () => {
      for (const [name, keyPath] of STORES) request.result.createObjectStore(name, { keyPath });
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

function withStore<T>(name: string, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T>;
function withStore(name: string, mode: IDBTransactionMode, run: (store: IDBObjectStore) => void): Promise<void>;
async function withStore<T>(
  name: string, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | void,
) {
  const db = await openDb();
  const tx = db.transaction(name, mode);
  const request = run(tx.objectStore(name));
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return request?.result;
}

const indexRecord = (key: string, value: string) => ({ key, value, cacheCategory: 'search-index' });

type Guide = { data: { programmes: string[] } };
type Programme = [start: number, end: number, title: string, ...unknown[]];
type CatalogRow = { format: number };

function ch1Programmes(guide: Guide): Programme[] {
  for (const block of guide.data.programmes) {
    const entries: (string | unknown[])[] = JSON.parse(block);
    for (let index = 0; index < entries.length; index += 2) {
      if (entries[index] !== 'ch1') continue;
      const fields = entries[index + 1];
      if (!Array.isArray(fields)) throw new Error('Missing programme fields');
      const list: Programme[] = [];
      for (let field = 0; field < fields.length; field += 6) {
        list.push(fields.slice(field, field + 6) as Programme);
      }
      return list;
    }
  }
  return [];
}

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  localStorage.clear();
  (await openDb()).close();
});

describe('TV profiles in the installed player', () => {
  const playlist = { id: 'p1', url: 'http://host/a' };
  const snapshot = 'live-categories:p1';
  const options: BenchmarkFixtureOptions = {
    ...FIXTURE, accountId: playlist.id, profilePlaylist: playlist,
    epgUrl: 'http://host/a/guide',
  };

  it.each([FIXTURE, options])('isolates all accounts and reminders on each install: $accountId', async (fixture) => {
    const records = {
      'channel-state': { key: 'live-categories:p2', value: { ids: ['1'] } },
      reminders: { key: 'reminder:ch1', value: { startMs: Date.now() + HOUR } },
    };
    for (const [name, row] of Object.entries(records)) {
      await withStore(name, 'readwrite', store => store.put(row));
    }
    for (const keepBackup of [false, true]) {
      await installBenchmarkFixture({ ...fixture, keepBackup });
      for (const name of Object.keys(records)) {
        expect(await withStore(name, 'readonly', store => store.count())).toBe(0);
        await withStore(name, 'readwrite', store => store.put({ key: 'fixture', value: 1 }));
      }
    }
    await cleanupBenchmarkFixture(FIXTURE);
    for (const [name, row] of Object.entries(records)) {
      expect(await withStore(name, 'readonly', store => store.getAll())).toEqual([row]);
    }
  });

  it('only restores the selected keys from an older core backup and refuses to reuse it', async () => {
    const data = {
      localStorage: {}, playlistCache: null, playlistChunks: [], recentlyWatched: [], playbackProgress: [],
      parentalConfig: null, channelState: [{ key: snapshot, record: { key: snapshot, value: 1 } }],
    };
    await withStore('user-meta', 'readwrite', store => store.put({ key: FIXTURE.backupKey, data }));
    const unrelated = { key: 'other', value: 2 };
    for (const name of ['channel-state', 'reminders']) {
      await withStore(name, 'readwrite', store => store.put(unrelated));
    }
    await expect(installBenchmarkFixture({ ...FIXTURE, keepBackup: true })).rejects.toThrow(/backup/);
    await cleanupBenchmarkFixture(FIXTURE);
    expect(await withStore('channel-state', 'readonly', store => store.getAll())).toEqual([
      { key: snapshot, value: 1 }, unrelated,
    ]);
    expect(await withStore('reminders', 'readonly', store => store.getAll())).toEqual([unrelated]);
  });

  it('rolls back both stores when reminder restoration fails and retries from the original backup', async () => {
    const device = { key: 'original', value: 1 };
    const fixture = { key: 'fixture', value: 2 };
    const stores = ['channel-state', 'reminders'];
    for (const name of stores) await withStore(name, 'readwrite', store => store.put(device));
    await installBenchmarkFixture(FIXTURE);
    for (const name of stores) await withStore(name, 'readwrite', store => store.put(fixture));
    const put = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === 'reminders') throw new Error('restore failed');
      return put.apply(this, args);
    });
    try {
      await expect(cleanupBenchmarkFixture(FIXTURE)).rejects.toThrow('restore failed');
    } finally {
      spy.mockRestore();
    }
    for (const name of stores) expect(await withStore(name, 'readonly', store => store.getAll())).toEqual([fixture]);
    expect(await cleanupBenchmarkFixture(FIXTURE)).toEqual({ restored: true });
    for (const name of stores) expect(await withStore(name, 'readonly', store => store.getAll())).toEqual([device]);
  });

  it('commits neither isolation nor the backup if the last clear aborts', async () => {
    const row = { key: 'original', value: 1 };
    const stores = ['channel-state', 'reminders'];
    for (const name of stores) await withStore(name, 'readwrite', store => store.put(row));
    const clear = IDBObjectStore.prototype.clear;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'clear').mockImplementation(function (this: IDBObjectStore) {
      const request = clear.call(this);
      if (this.name === 'reminders') request.onsuccess = () => this.transaction.abort();
      return request;
    });
    try {
      await expect(installBenchmarkFixture(FIXTURE)).rejects.toBeDefined();
    } finally {
      spy.mockRestore();
    }
    expect(await withStore('user-meta', 'readonly', store => store.get(FIXTURE.backupKey))).toBeUndefined();
    for (const name of stores) expect(await withStore(name, 'readonly', store => store.getAll())).toEqual([row]);
    await installBenchmarkFixture(FIXTURE);
    await cleanupBenchmarkFixture(FIXTURE);
    for (const name of stores) expect(await withStore(name, 'readonly', store => store.getAll())).toEqual([row]);
  });

  it('starts each profile cold in the player database and restores the first backup after an interruption', async () => {
    localStorage.setItem('iptv_playlists', 'original');
    const original = { key: FIXTURE.playlistKey, data: ['ch1'] };
    await withStore('playlist-cache', 'readwrite', store => store.put(original));
    await withStore('parental-control', 'readwrite', store => store.put({ key: 'config', value: 1 }));
    await withStore('channel-state', 'readwrite', store => store.put({ key: snapshot, value: 1 }));
    await withStore('catalog-cache', 'readwrite', store => store.put({ key: ['p2|vod_all', 0] }));
    await withStore('epg-cache', 'readwrite', store => store.put({ url: EPG_URL }));
    await withStore('cache-meta', 'readwrite', store => store.put({ category: 'entry-index', version: 1 }));
    await installBenchmarkFixture(options);
    expect(JSON.parse(localStorage.getItem('iptv_playlists')!)).toEqual([playlist]);
    expect(await withStore('parental-control', 'readonly', store => store.get('config'))).toBeUndefined();
    await expect(installBenchmarkFixture(options)).rejects.toThrow(/interrupted/);
    const next = { ...options, keepBackup: true, epgUrl: 'http://host/b/guide',
      profilePlaylist: { ...playlist, url: 'http://host/b' } };
    for (const point of [options, next]) {
      if (point.keepBackup) await installBenchmarkFixture(point);
      expect(await withStore('playlist-cache', 'readonly', store => store.count())).toBe(0);
      expect(await withStore('cache-meta', 'readonly', store => store.get('entry-index'))).toBeUndefined();
      expect(await withStore('channel-state', 'readonly', store => store.get(snapshot))).toBeUndefined();
      expect(await withStore('catalog-cache', 'readonly', store => store.getAllKeys())).toEqual([['p2|vod_all', 0]]);
      expect(await withStore('epg-cache', 'readonly', store => store.getAllKeys())).toEqual([EPG_URL]);
      await withStore('playlist-cache', 'readwrite', store => store.put({ key: `${FIXTURE.playlistKey}#00000` }));
      await withStore('epg-cache', 'readwrite', store => store.put({ url: point.epgUrl }));
      await withStore('channel-state', 'readwrite', store => store.put({ key: snapshot, value: 2 }));
      await withStore('catalog-cache', 'readwrite', store => {
        store.put({ key: 'p1|vod_categories' });
        store.put({ key: ['p1|vod_all', 0] });
      });
    }
    await cleanupBenchmarkFixture(FIXTURE);
    expect(localStorage.getItem('iptv_playlists')).toBe('original');
    expect(await withStore('playlist-cache', 'readonly', store => store.getAll())).toEqual([original]);
    expect(await withStore('epg-cache', 'readonly', store => store.getAllKeys())).toEqual([EPG_URL]);
    expect(await withStore('catalog-cache', 'readonly', store => store.getAllKeys())).toEqual([['p2|vod_all', 0]]);
    expect(await withStore('parental-control', 'readonly', store => store.get('config'))).toMatchObject({ value: 1 });
    expect(await withStore('channel-state', 'readonly', store => store.get(snapshot))).toMatchObject({ value: 1 });
    expect(await withStore('user-meta', 'readonly', store => store.get(FIXTURE.backupKey))).toBeUndefined();
  });
});

describe('settled Search fixture', () => {
  it('cleans up the on-device guide if the TV disconnects before Timeline restoration', async () => {
    await installBenchmarkFixture(FIXTURE);
    await installGuideTimelineFixture(FIXTURE);
    const saved = () => withStore('user-meta', 'readonly', store => store.get([FIXTURE.backupKey, 'timeline']));
    expect(await saved()).toMatchObject({ original: { url: FIXTURE.epgUrl } });
    await cleanupBenchmarkFixture(FIXTURE);
    expect(await saved()).toBeUndefined();
    expect(await withStore('epg-cache', 'readonly', store => store.get(FIXTURE.epgUrl))).toBeUndefined();
  });

  it('seeds readable large categories and keeps the whole catalogs readable when aging them', async () => {
    const scale = CATEGORY_PAGE_THRESHOLD + 1;
    await installBenchmarkFixture({ ...FIXTURE, scale });
    const read = async (suffix: string) => {
      const key = `${FIXTURE.accountId}|${suffix}`;
      const chunks = await withStore<unknown[]>('catalog-cache', 'readonly', store =>
        store.getAll(catalogChunkRange(key, IDBKeyRange)));
      const record = joinCatalogRecord(key, undefined, chunks);
      if (!Array.isArray(record?.data) || typeof record.timestamp !== 'number') {
        throw new Error(`Invalid catalog record: ${key}`);
      }
      return { data: record.data, timestamp: record.timestamp };
    };
    for (const suffix of ['vod_streams|13', 'series|13']) {
      expect((await read(suffix)).data.length).toBe(scale);
    }
    const before = (await read('vod_all')).timestamp;
    await staleSearchCatalogRecords(FIXTURE);
    expect((await read('vod_all')).timestamp).toBeLessThan(before);
    expect((await read('series_all')).data.length).toBe(scale);
    await cleanupBenchmarkFixture(FIXTURE);
    expect(await withStore('catalog-cache', 'readonly', store => store.count())).toBe(0);
  });

  it('keeps its guide needle on air for the run at any time of day, with the same programme count', async () => {
    const day = new Date();
    day.setHours(0, 0, 0, 0);
    const midnight = day.getTime();
    const counts = new Set<number>();
    for (const offset of [10 * 60_000, 11 * HOUR + 59.5 * 60_000, 12 * HOUR, 12 * HOUR + 59 * 60_000 + 59_000,
      13 * HOUR, 14.5 * HOUR, 23.9 * HOUR]) {
      globalThis.indexedDB = new IDBFactory();
      localStorage.clear();
      (await openDb()).close();
      await installBenchmarkFixture(FIXTURE);
      const now = midnight + offset;
      const fixture = await installMixedScriptSearchFixture({ ...FIXTURE, now });
      counts.add(fixture.programmes);
      const guide = await withStore<Guide>('epg-cache', 'readonly', store => store.get(EPG_URL));
      const list = ch1Programmes(guide);
      const needle = list.find(programme => programme[2] === fixture.guideTitle);
      expect(needle?.slice(0, 2)).toEqual([now - HOUR, now + 2 * HOUR]);
      expect(list).toHaveLength(4);
      for (const programme of list) {
        if (programme === needle) continue;
        expect(programme[1] <= now - HOUR || programme[0] >= now + 2 * HOUR).toBe(true);
      }
      expect(list.map(programme => programme[0])).toEqual(list.map(programme => programme[0]).sort((a, b) => a - b));
    }
    expect([...counts]).toEqual([FIXTURE.scale + 4]);
  });

  it('uses the supplied catalog format for both the header and its chunks', async () => {
    const catalogFormat = CACHE_FORMAT.catalog + 1;
    await installBenchmarkFixture({ ...FIXTURE, catalogFormat, scale: CATALOG_CHUNK_SIZE + 1 });
    const rows = await withStore<CatalogRow[]>('catalog-cache', 'readonly', store =>
      store.getAll(catalogChunkRange(`${FIXTURE.accountId}|vod_all`, IDBKeyRange)));
    expect(rows.map(row => row.format)).toEqual([catalogFormat, catalogFormat, catalogFormat]);
  });

  it('uses the supplied formats for fixture installation, settled Search and cleanup', async () => {
    const catalogFormat = CACHE_FORMAT.catalog + 1;
    const playlistKey = 'fixture-key';
    const epgFormat = 'fixture-guide';
    const options = { ...FIXTURE, catalogFormat, playlistKey, epgFormat };
    await installBenchmarkFixture(options);
    expect(await withStore('playlist-cache', 'readonly', store => store.getAllKeys()))
      .toEqual([playlistKey, `${playlistKey}#000000`]);
    expect(await withStore('epg-cache', 'readonly', store => store.get(EPG_URL)))
      .toMatchObject({ data: { format: epgFormat } });
    const rows = await withStore<CatalogRow[]>('catalog-cache', 'readonly', store => store.getAll());
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(row => row.format === catalogFormat)).toBe(true);
    expect((await installMixedScriptSearchFixture(options)).channels).toBe(FIXTURE.scale);
    await cleanupBenchmarkFixture(options);
    expect(await withStore('playlist-cache', 'readonly', store => store.count())).toBe(0);
  });

  it('leaves the cache accounting for the app to rebuild, and keeps the backup across a second install', async () => {
    await withStore('cache-meta', 'readwrite', store => store.put({ category: 'entry-index', version: 1, updatedAt: 1 }));
    await installBenchmarkFixture(FIXTURE);
    expect(await withStore('cache-meta', 'readonly', store => store.get('entry-index'))).toBeUndefined();
    const backup = await withStore('user-meta', 'readonly', store => store.get(FIXTURE.backupKey));
    await withStore('cache-meta', 'readwrite', store => store.put({ category: 'entry-index', version: 1, updatedAt: 2 }));
    await installBenchmarkFixture({ ...FIXTURE, keepBackup: true });
    expect(await withStore('cache-meta', 'readonly', store => store.get('entry-index'))).toBeUndefined();
    expect(await withStore('user-meta', 'readonly', store => store.get(FIXTURE.backupKey))).toEqual(backup);
  });

  it('restores the device records and has the app rebuild its accounting from what is stored', async () => {
    const fields = { timestamp: 5, createdAt: 5, updatedAt: 5, lastAccessedAt: 5, expiresAt: null, byteSize: 100 };
    const deviceHead = {
      ...fields, key: FIXTURE.playlistKey, cacheCategory: 'playlist', data: { chunkCount: 1, channelCount: 1 },
    };
    const deviceChunk = { key: `${FIXTURE.playlistKey}#00000`, timestamp: 5, channels: [{ name: 'ch1' }] };
    const prunedKey = 'device|vod';
    await withStore('playlist-cache', 'readwrite', (store) => {
      store.put(deviceHead);
      store.put(deviceChunk);
    });
    await withStore('catalog-cache', 'readwrite', store => store.put({ key: prunedKey, data: [] }));
    await withStore('cache-meta', 'readwrite', (store) => {
      store.put({ category: 'entry-index', version: 1, updatedAt: 1 });
      store.put({ category: 'total', bytes: 777, entries: 1, updatedAt: 1 });
      store.put({
        category: `entry:catalog-cache:${prunedKey}`,
        cacheCategory: 'catalog',
        store: 'catalog-cache',
        key: prunedKey,
        byteSize: 777,
        expiresAt: null,
        lastAccessedAt: 1,
      });
    });
    await installBenchmarkFixture(FIXTURE);
    // During the run the accounting is current again (the runner had the app
    // rebuild it), then the app prunes a device record and writes its own.
    await withStore('cache-meta', 'readwrite', store => store.put({ category: 'entry-index', version: 1, updatedAt: 2 }));
    await withStore('catalog-cache', 'readwrite', store => store.delete(prunedKey));
    await withStore('channel-health-cache', 'readwrite', store => store.put({
      ...fields, key: 'h1', cacheCategory: 'health', data: { status: 'healthy' },
    }));

    await cleanupBenchmarkFixture(FIXTURE);
    expect(await withStore('cache-meta', 'readonly', store => store.get('entry-index'))).toBeUndefined();
    expect(await withStore('playlist-cache', 'readonly', store => store.getAll())).toEqual([deviceHead, deviceChunk]);
    expect(await withStore('user-meta', 'readonly', store => store.get(FIXTURE.backupKey))).toBeUndefined();
    const counts: Record<string, number> = {};
    for (const store of ['epg-cache', 'catalog-cache', 'channel-health-cache']) {
      counts[store] = (await withStore(store, 'readonly', target => target.getAllKeys())).length;
    }

    vi.resetModules();
    const { getCacheUsage } = await import('../../src/services/idb-cache');
    const usage = await getCacheUsage();
    expect(usage.categories.catalog.entries).toBe(counts['catalog-cache']);
    expect(usage.categories.epg.entries).toBe(counts['epg-cache']);
    expect(usage.categories.health.entries).toBe(1);
    expect(usage.categories.playlist.entries).toBe(1);
    expect(usage.total.entries).toBe(counts['catalog-cache'] + counts['epg-cache'] + 2);
  });

  it('leaves the device playlist, guide, and indexes alone without a backup', async () => {
    const head = { key: FIXTURE.playlistKey, timestamp: 5, data: { chunkCount: 1, channelCount: 1 } };
    const chunk = { key: `${FIXTURE.playlistKey}#00000`, timestamp: 5, channels: [{ name: 'ch1' }] };
    const indexKey = `playlist-cache|${FIXTURE.playlistKey}|5|v${CACHE_FORMAT.search}`;
    await withStore('playlist-cache', 'readwrite', (store) => {
      store.put(head);
      store.put(chunk);
    });
    await withStore('epg-cache', 'readwrite', store => store.put({ url: EPG_URL, timestamp: 5, data: {} }));
    await withStore('search-index-cache', 'readwrite', store => store.put(indexRecord(indexKey, 'device index')));

    await cleanupBenchmarkFixture(FIXTURE);
    expect(await withStore('playlist-cache', 'readonly', store => store.getAll())).toEqual([head, chunk]);
    expect(await withStore('epg-cache', 'readonly', store => store.get(EPG_URL))).toBeDefined();
    expect(await withStore('search-index-cache', 'readonly', store => store.getAllKeys()))
      .toEqual([indexKey]);
  });

  it('rejects damaged snapshots before writing and restores after the backup is repaired', async () => {
    localStorage.setItem('device', 'original');
    await installBenchmarkFixture(FIXTURE);
    const saved = await withStore<{ key: string; data: Record<string, unknown> }>(
      'user-meta', 'readonly', store => store.get(FIXTURE.backupKey),
    );
    const records = {
      'playlist-cache': { key: FIXTURE.playlistKey, data: ['ch1'] },
      'recently-watched': { key: 'live:ch1', value: { channelKey: 'ch1' } },
      'playback-progress': { key: 'catchup:ch1:1', value: { channelKey: 'ch1' } },
    };
    for (const [name, row] of Object.entries(records)) await withStore(name, 'readwrite', store => store.put(row));
    const storage = { ...localStorage };
    for (const data of [
      null, {}, { device: 'not a legacy backup' }, { localStorage: {} },
      { ...saved.data, localStorage: null },
      { ...saved.data, localStorage: { device: 123 } },
      { ...saved.data, playlistCache: { key: 'other' } },
      { ...saved.data, playlistCache: { key: FIXTURE.playlistKey, data: { chunkCount: 1 } }, playlistChunks: [] },
      { ...saved.data, playlistChunks: [{ key: 'other#000000' }] },
      { ...saved.data, playlistChunks: [{ key: `${FIXTURE.playlistKey}#000000`, channels: {} }] },
      { ...saved.data, recentlyWatched: null },
      { ...saved.data, playbackProgress: [{}] },
      { ...saved.data, parentalConfig: { key: 'other', value: {} } },
      { ...saved.data, channelState: [{ key: 'ch1', record: { key: 'ch2', value: {} } }] },
      { ...saved.data, channelState: { states: [], reminders: null } },
      { ...saved.data, channelState: { states: [{ key: 'ch1' }], reminders: [] } },
      { ...saved.data, channelState: { states: [], reminders: [{ key: 'r1', value: 1 }, { key: 'r1', value: 2 }] } },
      { ...saved.data, profile: { accountId: 'p1', epgUrl: EPG_URL, states: [], reminders: 'bad' } },
    ]) {
      const broken = { ...saved, data };
      await withStore('user-meta', 'readwrite', store => store.put(broken));
      const transaction = vi.spyOn(IDBDatabase.prototype, 'transaction');
      try {
        await expect(cleanupBenchmarkFixture(FIXTURE)).rejects.toThrow(/Invalid benchmark backup/);
        expect(transaction.mock.calls.some(([, mode]) => mode === 'readwrite')).toBe(false);
      } finally {
        transaction.mockRestore();
      }
      expect(await withStore('user-meta', 'readonly', store => store.get(saved.key))).toEqual(broken);
      expect({ ...localStorage }).toEqual(storage);
    }
    for (const [name, row] of Object.entries(records)) {
      expect(await withStore(name, 'readonly', store => store.get(row.key))).toEqual(row);
    }
    await withStore('user-meta', 'readwrite', store => store.put(saved));
    expect(await cleanupBenchmarkFixture(FIXTURE)).toEqual({ restored: true });
    expect({ ...localStorage }).toEqual({ device: 'original' });
    expect(await withStore('user-meta', 'readonly', store => store.get(saved.key))).toBeUndefined();
  });

  it('restores a legacy settings-only backup without replacing the device playlist', async () => {
    const backup = { key: FIXTURE.backupKey, timestamp: 1, data: { iptv_playlists: 'original' } };
    const playlist = { key: FIXTURE.playlistKey, data: ['ch1'] };
    await withStore('catalog-cache', 'readwrite', store => store.put(backup));
    await withStore('playlist-cache', 'readwrite', store => store.put(playlist));
    expect(await cleanupBenchmarkFixture(FIXTURE)).toEqual({ restored: true });
    expect(localStorage.getItem('iptv_playlists')).toBe('original');
    expect(await withStore('playlist-cache', 'readonly', store => store.get(playlist.key))).toEqual(playlist);
    expect(await withStore('catalog-cache', 'readonly', store => store.get(backup.key))).toBeUndefined();
  });

  it('refuses conflicting backups and can retry with just the legacy snapshot', async () => {
    const legacy = {
      key: FIXTURE.backupKey, timestamp: 1,
      data: {
        localStorage: { device: 'original' }, playlistCache: { key: 'combined', data: { channels: [] } },
        cacheMeta: [], recentlyWatched: [{ key: 'live:ch1', value: { channelKey: 'ch1' } }], playbackProgress: [],
      },
    };
    await installBenchmarkFixture(FIXTURE);
    const current = await withStore('user-meta', 'readonly', store => store.get(FIXTURE.backupKey));
    await withStore('catalog-cache', 'readwrite', store => store.put(legacy));
    await expect(cleanupBenchmarkFixture(FIXTURE)).rejects.toThrow(/conflicting backups/);
    expect(await withStore('user-meta', 'readonly', store => store.get(legacy.key))).toEqual(current);
    expect(await withStore('catalog-cache', 'readonly', store => store.get(legacy.key))).toEqual(legacy);
    await withStore('user-meta', 'readwrite', store => store.delete(legacy.key));
    await cleanupBenchmarkFixture(FIXTURE);
    expect(localStorage.getItem('device')).toBe('original');
    expect(await withStore('playlist-cache', 'readonly', store => store.get('combined'))).toEqual(legacy.data.playlistCache);
    expect(await withStore('recently-watched', 'readonly', store => store.getAll())).toEqual(legacy.data.recentlyWatched);
  });

  it('commits nothing and keeps the backup when the restore fails partway', async () => {
    const deviceHead = { key: FIXTURE.playlistKey, timestamp: 5, data: { chunkCount: 1, channelCount: 1 } };
    const deviceChunk = { key: `${FIXTURE.playlistKey}#00000`, timestamp: 5, channels: [{ name: 'ch1' }] };
    await withStore('playlist-cache', 'readwrite', (store) => {
      store.put(deviceHead);
      store.put(deviceChunk);
    });
    localStorage.setItem('device', 'kept');
    await installBenchmarkFixture(FIXTURE);
    const snapshot = async () => ({
      playlist: await withStore('playlist-cache', 'readonly', store => store.getAll()),
      guide: await withStore('epg-cache', 'readonly', store => store.getAllKeys()),
      meta: await withStore('cache-meta', 'readonly', store => store.getAll()),
      backup: await withStore('user-meta', 'readonly', store => store.get(FIXTURE.backupKey)),
      storage: { ...localStorage },
    });
    const before = await snapshot();
    const put = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === 'playlist-cache' && args[0].key === deviceChunk.key) throw new Error('restore failed');
      return put.apply(this, args);
    });
    await expect(cleanupBenchmarkFixture(FIXTURE)).rejects.toThrow('restore failed');
    spy.mockRestore();
    expect(await snapshot()).toEqual(before);

    await cleanupBenchmarkFixture(FIXTURE);
    expect(await withStore('playlist-cache', 'readonly', store => store.getAll())).toEqual([deviceHead, deviceChunk]);
    expect(localStorage.getItem('device')).toBe('kept');
    expect(await withStore('user-meta', 'readonly', store => store.get(FIXTURE.backupKey))).toBeUndefined();
  });

  it('refuses a second install without a backup to keep', async () => {
    await expect(installBenchmarkFixture({ ...FIXTURE, keepBackup: true }))
      .rejects.toThrow('No benchmark backup to keep');
  });
});
