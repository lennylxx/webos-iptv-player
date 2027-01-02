import type { CatchupProgressEntry, EpgChannel, Programme } from '../../src/types.ts';
import type { BenchmarkFixtureOptions } from '../shared/types.ts';

type StartupBackup = {
  states: unknown[] | null;
  reminders: unknown[] | null;
};
type ProfileBackup = Pick<BenchmarkFixtureOptions, 'accountId' | 'epgUrl'> & StartupBackup;

type PlaylistChunk = { channels: { url: string }[] | { source: string; flat: unknown[]; count: number } };
type PendingBackup = {
  data: { profile?: ProfileBackup; channelState?: StartupBackup | unknown[] | null; playlistChunks?: PlaylistChunk[] | null };
};

// Shared fixture, measurement, and assertion functions used by both runners.
// Browser functions run inside the app page via `fn.toString()`, so those
// functions must stay self-contained and must not close over Node APIs.

export async function measureFixtureSetup(options: BenchmarkFixtureOptions, io: {
    installParserBundle(): Promise<void>;
    evaluate(fn: typeof installBenchmarkFixture, options: BenchmarkFixtureOptions): Promise<unknown>;
  }) {
  await io.installParserBundle();
  const started = Date.now();
  await io.evaluate(installBenchmarkFixture, options);
  return Date.now() - started;
}

export async function installBenchmarkFixture(options: BenchmarkFixtureOptions) {
    const { playlistKey, epgFormat } = options;
    if (!playlistKey || !epgFormat) throw new Error('Missing playlist or guide cache format');
    if (!Number.isSafeInteger(options.catalogFormat)) throw new Error('Missing catalog cache format');
    const api = window.__IPTV_BENCHMARK__;
    if (!options.profilePlaylist && !api) throw new Error('Missing benchmark cache writers');
    const playlistRange = () => IDBKeyRange.bound(`${playlistKey}#`, `${playlistKey}#\uffff`);
    const openDb = () => new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('iptv');
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('epg-cache')) {
          db.createObjectStore('epg-cache', { keyPath: 'url' });
        }
        if (!db.objectStoreNames.contains('catalog-cache')) {
          db.createObjectStore('catalog-cache', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('subtitle-cache')) {
          db.createObjectStore('subtitle-cache', { keyPath: 'key' });
        }
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    const requestValue = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const transactionDone = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    const cacheRecord = <T extends { timestamp: number }>(
      category: 'epg' | 'playlist' | 'catalog',
      value: T,
      expiresAt = Date.now() + 6 * 60 * 60 * 1000,
    ) => {
      const timestamp = typeof value.timestamp === 'number' ? value.timestamp : Date.now();
      const record = {
        ...value,
        cacheCategory: category,
        createdAt: timestamp,
        updatedAt: timestamp,
        lastAccessedAt: timestamp,
        expiresAt,
        byteSize: 0,
      };
      if (category !== 'playlist') record.byteSize = new TextEncoder().encode(JSON.stringify(record)).byteLength;
      return record;
    };

    const db = await openDb();
    const backupStores = ['catalog-cache', 'user-meta'];
    const startupStores = ['channel-state', 'reminders'].filter(name => db.objectStoreNames.contains(name));
    if (options.profilePlaylist && startupStores.length !== 2) {
      db.close();
      throw new Error('Missing profile startup stores');
    }
    const existingTx = db.transaction(backupStores, 'readonly');
    const [userBackup, legacyBackup] = await Promise.all([
      requestValue<PendingBackup | undefined>(existingTx.objectStore('user-meta').get(options.backupKey)),
      requestValue<PendingBackup | undefined>(existingTx.objectStore('catalog-cache').get(options.backupKey)),
    ]);
    const existing = userBackup || legacyBackup;
    // `keepBackup` installs the fixture again over a run's own state and keeps
    // the backup the first install took of the device.
    let playlistChunks: PlaylistChunk[] | null = null;
    let savedProfile: ProfileBackup | undefined;
    if (options.keepBackup) {
      if (!existing || !existing.data) {
        db.close();
        throw new Error('No benchmark backup to keep for the second fixture install');
      }
      savedProfile = existing.data.profile;
      if (Boolean(savedProfile) !== Boolean(options.profilePlaylist)
        || (options.profilePlaylist && savedProfile?.accountId !== options.accountId)) {
        db.close();
        throw new Error('The pending backup belongs to a different fixture');
      }
      const snapshot = savedProfile || existing.data.channelState;
      if (legacyBackup || !snapshot || Array.isArray(snapshot)
        || (db.objectStoreNames.contains('channel-state') ? !Array.isArray(snapshot.states) : snapshot.states !== null)
        || (db.objectStoreNames.contains('reminders') ? !Array.isArray(snapshot.reminders) : snapshot.reminders !== null)) {
        db.close();
        throw new Error('Incomplete startup backup. Run npm run bench -- cleanup --tv first.');
      }
      playlistChunks = existing.data.playlistChunks || null;
    } else if (existing) {
      db.close();
      throw new Error(
        'An interrupted TV benchmark backup exists. Run npm run bench -- cleanup --tv first.',
      );
    }

    if (!options.keepBackup) {
      const backup: Record<string, string | null> = {};
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (key !== null) backup[key] = localStorage.getItem(key);
      }
      let playlistCache: unknown = null;
      if (db.objectStoreNames.contains('playlist-cache')) {
        const playlistTx = db.transaction('playlist-cache', 'readonly');
        const playlistStore = playlistTx.objectStore('playlist-cache');
        [playlistCache, playlistChunks] = await Promise.all([
          requestValue(playlistStore.get(playlistKey)),
          requestValue(playlistStore.getAll(playlistRange())),
        ]);
        playlistCache = playlistCache || null;
      }
      let recentlyWatched: unknown[] | null = null;
      if (db.objectStoreNames.contains('recently-watched')) {
        const recentTx = db.transaction('recently-watched', 'readonly');
        recentlyWatched = await requestValue(
          recentTx.objectStore('recently-watched').getAll(),
        );
      }
      let playbackProgress: unknown[] | null = null;
      if (db.objectStoreNames.contains('playback-progress')) {
        const progressTx = db.transaction('playback-progress', 'readonly');
        playbackProgress = await requestValue(
          progressTx.objectStore('playback-progress').getAll(),
        );
      }
      const hasParental = db.objectStoreNames.contains('parental-control');
      // Every startup can prune other accounts' snapshots or expire reminders.
      // Read, save and isolate them with the PIN in the same transaction.
      const stores = [...backupStores, ...startupStores];
      if (hasParental) stores.push('parental-control');
      const backupTx = db.transaction(stores, 'readwrite');
      let pendingBackup = false;
      const readAll = (name: string) => startupStores.includes(name) ? backupTx.objectStore(name).getAll() : null;
      const states = readAll('channel-state');
      const reminders = readAll('reminders');
      const parental = hasParental ? backupTx.objectStore('parental-control').get('config') : null;
      const userMarker = backupTx.objectStore('user-meta').get(options.backupKey);
      const legacyMarker = backupTx.objectStore('catalog-cache').get(options.backupKey);
      // Requests finish in order. Repeat the marker check under the write lock.
      legacyMarker.onsuccess = () => {
        if (userMarker.result || legacyMarker.result) {
          pendingBackup = true;
          backupTx.abort();
          return;
        }
        const startup = { states: states?.result || null, reminders: reminders?.result || null };
        backupTx.objectStore('user-meta').put({
          key: options.backupKey,
          data: {
            localStorage: backup,
            playlistCache,
            playlistChunks,
            recentlyWatched,
            playbackProgress,
            parentalConfig: parental?.result || null,
            channelState: options.profilePlaylist ? null : startup,
            ...(options.profilePlaylist && {
              profile: { accountId: options.accountId, epgUrl: options.epgUrl, ...startup },
            }),
          },
        });
        if (hasParental) backupTx.objectStore('parental-control').delete('config');
        for (const name of startupStores) backupTx.objectStore(name).clear();
      };
      try {
        await transactionDone(backupTx);
      } catch (error) {
        db.close();
        if (pendingBackup) {
          throw new Error(
            'An interrupted TV benchmark backup exists. Run npm run bench -- cleanup --tv first.',
          );
        }
        throw error;
      }
    }

    // Network profiles need a cold account, not the ordinary preloaded catalog.
    if (options.profilePlaylist) {
      try {
        const tx = db.transaction([
          'user-meta', 'playlist-cache', 'catalog-cache', 'epg-cache', 'cache-meta',
          'recently-watched', 'playback-progress', ...startupStores,
        ], 'readwrite');
        const playlist = tx.objectStore('playlist-cache');
        playlist.delete(playlistKey);
        playlist.delete(playlistRange());
        const prefix = options.accountId + '|';
        const catalog = tx.objectStore('catalog-cache');
        catalog.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'));
        catalog.delete(IDBKeyRange.bound([prefix], [prefix + '\uffff']));
        tx.objectStore('epg-cache').delete(options.epgUrl);
        if (savedProfile && savedProfile.epgUrl !== options.epgUrl) {
          // The fixture server can bind a new port between profiles.
          tx.objectStore('epg-cache').delete(savedProfile.epgUrl);
          savedProfile.epgUrl = options.epgUrl;
          tx.objectStore('user-meta').put(existing);
        }
        tx.objectStore('cache-meta').delete('entry-index');
        for (const name of ['recently-watched', 'playback-progress', ...(options.keepBackup ? startupStores : [])]) {
          tx.objectStore(name).clear();
        }
        await transactionDone(tx);
        localStorage.clear();
        localStorage.setItem('iptv_playlists', JSON.stringify([options.profilePlaylist]));
        return { channels: 0 };
      } finally {
        db.close();
      }
    }

    let firstUrl = 'http://host/0';
    try {
      const block = playlistChunks?.[0]?.channels;
      const first = Array.isArray(block) && block[0];
      firstUrl = (first && first.url) || firstUrl;
    } catch {
      // Keep the synthetic fallback.
    }
    localStorage.clear();
    const channels = Array.from({ length: options.scale }, (_, index) => ({
      id: index < 2 ? `ch${String(index)}` : '',
      name: index === options.scale - 1 ? 'RareChannelNeedle' : `Channel ${String(index)}`,
      logo: index < 12
        ? `data:image/png;name=${String(index)};base64,`
          + 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42Y'
          + 'AAAAASUVORK5CYII='
        : '',
      group: index === 0 ? 'Small Group' : `Group ${String(index % 100)}`,
      url: index === 0 ? firstUrl : `http://host/${String(index)}`,
      extras: null,
      playlistIds: [options.accountId],
      catchup: '',
      catchupSource: '',
      catchupDays: 0,
    }));
    const fnv1a = (value: string) => {
      let hash = 0x811c9dc5;
      for (let index = 0; index < value.length; index++) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
      }
      return (hash >>> 0).toString(16).padStart(8, '0');
    };
    const recentLive = [];
    const catchupProgress: Record<string, CatchupProgressEntry & { expiresAt: number }> = {};
    const recentNow = Date.now();
    for (let rank = 0; rank < 50; rank++) {
      const channel = channels[rank];
      const channelKey = fnv1a(channel.url);
      const updatedAt = recentNow - rank * 1000;
      if (rank % 2 === 0) {
        recentLive.push({ channelKey, updatedAt });
      } else {
        channel.catchupSource = 'http://host/catchup';
        channel.catchupDays = 7;
        const progStart = recentNow - (rank + 1) * 60_000;
        const progEnd = progStart + 30 * 60_000;
        catchupProgress[`${channelKey}|${String(progStart)}`] = {
          channelKey,
          progStart,
          progEnd,
          title: `Program ${String(rank)}`,
          description: `Description ${String(rank)}`,
          icon: '',
          position: 120,
          duration: 1800,
          updatedAt,
          completed: false,
          expiresAt: progEnd + 7 * 24 * 60 * 60 * 1000,
        };
      }
    }
    const account = {
      id: options.accountId,
      name: 'Benchmark',
      url: 'http://host',
      source: 'xtream',
      xtream: { username: 'u', password: 'p' },
    };
    const serializedPlaylists = JSON.stringify([account]);
    localStorage.setItem('iptv_playlists', serializedPlaylists);
    localStorage.setItem('iptv_selectedXtream', JSON.stringify(options.accountId));
    let sourceHash = 2166136261;
    for (let index = 0; index < serializedPlaylists.length; index++) {
      sourceHash ^= serializedPlaylists.charCodeAt(index);
      sourceHash = Math.imul(sourceHash, 16777619);
    }
    const epgSources = [{
        url: options.epgUrl,
        playlistIds: [options.accountId],
        kind: 'm3u',
    }];

    const day = new Date();
    day.setHours(0, 0, 0, 0);
    const base = day.getTime();
    const programs = Array.from({ length: options.scale }, (_, index) => ({
      start: new Date(base + index),
      stop: new Date(base + 60_000 + index),
      title: index === options.scale - 1 ? 'RareProgramNeedle' : `Program ${String(index)}`,
      description: '',
      category: '',
      icon: '',
    }));
    const transitionPrograms = [-1, 0, 1].map((dayOffset) => ({
      start: new Date(base + dayOffset * 24 * 60 * 60 * 1000 + 12 * 60 * 60 * 1000),
      stop: new Date(base + dayOffset * 24 * 60 * 60 * 1000 + 13 * 60 * 60 * 1000),
      title: `Transition ${String(dayOffset + 2)}`,
      description: '',
      category: '',
      icon: '',
    }));
    const epgChannels: Record<string, EpgChannel> = {};
    for (let index = 0; index < options.scale; index++) {
      const id = index < 2 ? `ch${String(index)}` : `guide-${String(index)}`;
      epgChannels[id] = {
        name: index === options.scale - 1
          ? 'RareGuideNeedle'
          : `Guide ${String(index)}`,
        icon: '',
      };
    }
    const categories = Array.from({ length: options.scale }, (_, index) => ({
      id: String(index + 7),
      name: `Category ${String(index + 7)}`,
    }));
    const movies = Array.from({ length: options.scale }, (_, index) => ({
      accountId: options.accountId,
      streamId: String(index),
      name: index === options.scale - 1 ? 'RareMovieNeedle' : `Movie ${String(index)}`,
      poster: '',
      rating: '',
      categoryId: '13',
      containerExtension: 'mp4',
    }));
    const series = Array.from({ length: options.scale }, (_, index) => ({
      accountId: options.accountId,
      seriesId: `s${String(index)}`,
      name: `Series ${String(index)}`,
      poster: '',
      rating: '',
      categoryId: '13',
    }));
    const episodes = Array.from({ length: options.scale }, (_, index) => ({
      id: `e${String(index)}`,
      title: `Episode ${String(index)}`,
      season: 1,
      episode: index + 1,
      containerExtension: 'mp4',
      durationSecs: 1500,
      plot: '',
      poster: '',
      subtitles: [],
    }));

    const fixtureStores = [
      ...(options.keepBackup ? startupStores : []),
      'epg-cache',
      'catalog-cache',
      'playlist-cache',
      'playback-progress',
      'recently-watched',
    ];
    const fixtureTx = db.transaction(fixtureStores, 'readwrite');
    if (options.keepBackup) {
      for (const name of startupStores) fixtureTx.objectStore(name).clear();
    }
    // The app's packed guide format, as it writes the cache
    // itself; a plain object guide would time a legacy read instead.
    const packBlocks = <T extends unknown[]>(entries: T[], perBlock: number, weight: (entry: T) => number) => {
      const blocks = [];
      let block: unknown[] = [];
      let count = 0;
      for (const entry of entries) {
        block.push(...entry);
        count += weight(entry);
        if (count >= perBlock) {
          blocks.push(JSON.stringify(block));
          block = [];
          count = 0;
        }
      }
      if (block.length) blocks.push(JSON.stringify(block));
      return blocks;
    };
    const flatPrograms = (list: Programme[]) => {
      const flat = [];
      for (const programme of list) {
        flat.push(
          programme.start.getTime(),
          programme.stop.getTime(),
          programme.title,
          programme.description,
          programme.category,
          programme.icon,
        );
      }
      return flat;
    };
    fixtureTx.objectStore('epg-cache').put(cacheRecord('epg', {
      url: options.epgUrl,
      timestamp: Date.now(),
      data: {
        format: epgFormat,
        meta: { tzOffsetMinutes: null },
        channels: packBlocks(
          Object.keys(epgChannels).map((id) => [id, epgChannels[id].name, epgChannels[id].icon, null]),
          500,
          () => 1,
        ),
        programmes: packBlocks<[string, (string | number)[]]>(
          [['ch0', flatPrograms(programs)], ['ch1', flatPrograms(transitionPrograms)]],
          500,
          (entry) => entry[1].length / 6,
        ),
      },
    }));
    // The app's chunked playlist format: a head that counts the channels and
    // chunk records of them (src/services/playlist-chunks.ts).
    const playlistRecord = cacheRecord('playlist', {
      key: playlistKey,
      timestamp: Date.now(),
      data: {
        sourceSignature: (sourceHash >>> 0).toString(16),
        liveIds: true,
        channels,
        epgSources,
        timestamp: Date.now(),
      },
    });
    api!.writePlaylist(fixtureTx.objectStore('playlist-cache'), playlistRecord);
    const catalog = fixtureTx.objectStore('catalog-cache');
    // The grid and Search both require the production layout above their respective thresholds.
    const put = (suffix: string, data: unknown, state?: typeof complete) => api!.putCatalogRecord(catalog, cacheRecord('catalog', {
      key: `${options.accountId}|${suffix}`,
      format: options.catalogFormat,
      timestamp: Date.now(),
      ...(state ? { state } : {}),
      data,
    }), IDBKeyRange);
    const complete = { complete: true, refreshAfter: Date.now() + 6 * 60 * 60 * 1000 };
    put('vod_categories', categories);
    put('vod_streams|13', movies);
    put('vod_all', movies, complete);
    put('series_categories', categories);
    put('series|13', series);
    put('series_all', series, complete);
    put('series_info|s0', { seasons: [1], episodesBySeason: { 1: episodes } });
    for (let category = 7; category <= 12; category++) {
      put(`vod_streams|${String(category)}`, []);
      put(`series|${String(category)}`, []);
    }
    const progressStore = fixtureTx.objectStore('playback-progress');
    for (const key of Object.keys(catchupProgress)) {
      const entry = catchupProgress[key];
      progressStore.put({
        key: `catchup:${entry.channelKey}|${String(entry.progStart)}`,
        value: entry,
        updatedAt: entry.updatedAt,
        expiresAt: entry.expiresAt,
      });
    }
    const recentStore = fixtureTx.objectStore('recently-watched');
    for (const entry of recentLive) {
      recentStore.put({
        key: `live:${entry.channelKey}`,
        value: entry,
        updatedAt: entry.updatedAt,
      });
    }
    await transactionDone(fixtureTx);

    // The app rebuilds its cache accounting from the stored records when
    // the entry index is missing; the runner has it do so before the app
    // starts (rebuildBenchmarkCacheAccounting).
    const metaTx = db.transaction('cache-meta', 'readwrite');
    metaTx.objectStore('cache-meta').delete('entry-index');
    await transactionDone(metaTx);
    db.close();
    return { channels: channels.length };
}

export async function rebuildBenchmarkDatabase() {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve();
    request.onblocked = () => reject(new Error('Benchmark database rebuild was blocked'));
  });
  await new Promise<void>((resolve, reject) => {
    // Seed only the fixture stores. The app upgrades the fresh database on first open.
    const request = indexedDB.open('iptv');
    request.onupgradeneeded = () => {
      const db = request.result;
      const cacheStores = [
        ['epg-cache', 'url'],
        ['catalog-cache', 'key'],
        ['subtitle-cache', 'key'],
        ['playlist-cache', 'key'],
        ['stream-mime-cache', 'key'],
      ];
      for (const [name, keyPath] of cacheStores) {
        const store = db.createObjectStore(name, { keyPath });
        store.createIndex('expiresAt', 'expiresAt');
        store.createIndex('lastAccessedAt', 'lastAccessedAt');
      }
      db.createObjectStore('cache-meta', { keyPath: 'category' });
      for (const name of [
        'favorites',
        'reminders',
        'channel-state',
        'watchlist',
        'playback-progress',
        'recently-watched',
        'online-sub-picks',
      ]) {
        const store = db.createObjectStore(name, { keyPath: 'key' });
        if (name === 'watchlist') store.createIndex('scope', 'scope');
        if (name === 'playback-progress') {
          store.createIndex('expiresAt', 'expiresAt');
          store.createIndex('updatedAt', 'updatedAt');
        }
        if (name === 'recently-watched') store.createIndex('updatedAt', 'updatedAt');
      }
      db.createObjectStore('user-meta', { keyPath: 'key' });
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
  });
}

// Restores what the fixture replaced from its backup. It runs in the app's
// stopped document, which has none of the app's polyfills, so it keeps to
// plain syntax and APIs. The stores are restored in one transaction, which a
// failure while queuing it aborts; localStorage follows once it commits, and
// only then does the backup go, so a failure leaves the backup for a retry.
// The app rebuilds its cache accounting on its next start.
export async function cleanupBenchmarkFixture(options: Pick<BenchmarkFixtureOptions, 'accountId' | 'epgUrl' | 'backupKey' | 'playlistKey'>) {
    const { playlistKey } = options;
    if (!playlistKey) throw new Error('Missing playlist cache key');
    const openDb = () => new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('iptv');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    const requestValue = (request: IDBRequest<unknown>) => new Promise<unknown>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    // A failed request reaches the transaction before tx.error is set, so the
    // transaction's abort reports it, with the request's error if need be.
    const transactionDone = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
      let requestError: DOMException | null = null;
      tx.oncomplete = () => resolve();
      tx.onerror = (event) => {
        if (!requestError && event && event.target) requestError = (event.target as IDBRequest<unknown>).error;
      };
      tx.onabort = () => reject(tx.error || requestError || new Error('The restore was aborted'));
    });

    const db = await openDb();
    try {
      const hasStore = (name: string) => db.objectStoreNames.contains(name);
      const backupStores = ['user-meta', 'catalog-cache'].filter(hasStore);
      if (!backupStores.length) return { restored: false };
      const readTx = db.transaction(backupStores, 'readonly');
      const readBackup = (name: string) => hasStore(name) && requestValue(readTx.objectStore(name).get(options.backupKey));
      const [current, legacy] = await Promise.all([readBackup('user-meta'), readBackup('catalog-cache')]);
      // The fixture never writes before the backup commits. Matching keys alone prove nothing.
      if (!current && !legacy) return { restored: false };
      function check(valid: unknown, field: string): asserts valid {
        if (!valid) throw new Error(`Invalid benchmark backup: ${field}`);
      }
      type Keyed = { key: string };
      const isObject = (value: unknown): value is Record<string, unknown> =>
        Object.prototype.toString.call(value) === '[object Object]';
      const isStorage = (value: unknown): value is Record<string, string> =>
        isObject(value) && Object.keys(value).every(key => typeof value[key] === 'string');
      const isKey = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
      const userRecord = (row: unknown): row is Keyed => isObject(row) && isKey(row.key) && 'value' in row;
      const records = (rows: unknown, valid = userRecord): rows is Keyed[] => {
        if (!Array.isArray(rows)) return false;
        const keys = new Set<string>();
        for (const row of rows) {
          if (!valid(row) || keys.has(row.key)) return false;
          keys.add(row.key);
        }
        return true;
      };

      check(!(current && legacy), 'conflicting backups');
      const marker = current || legacy;
      check(isObject(marker), 'data');
      const raw = marker.data;
      check(isObject(raw), 'data');
      // Only the earliest catalog-cache backups were bare localStorage maps.
      const settingsOnly = legacy && !('localStorage' in raw);
      const data: Record<string, unknown> = settingsOnly ? { localStorage: raw } : raw;
      const storage = data.localStorage;
      check(isStorage(storage) && (!settingsOnly || Object.keys(storage).length > 0), 'localStorage');

      const savedPlaylistKey = legacy && !('playlistChunks' in data) ? 'combined' : playlistKey;
      if (!settingsOnly) {
        const head = data.playlistCache;
        const validHead = (value: unknown): value is { data: object } =>
          isObject(value) && value.key === savedPlaylistKey && (isObject(value.data) || Array.isArray(value.data));
        check(head === null || (hasStore('playlist-cache') && validHead(head)), 'playlistCache');
        if (current || 'playlistChunks' in data) {
          const chunks = data.playlistChunks;
          const validChunk = (chunk: unknown): chunk is Keyed => {
            if (!isObject(chunk) || !isKey(chunk.key) || chunk.key.indexOf(`${playlistKey}#`) !== 0) return false;
            const block = chunk.channels;
            return Array.isArray(block) || (isObject(block) && typeof block.source === 'string'
              && Array.isArray(block.flat) && typeof block.count === 'number'
              && Number.isSafeInteger(block.count) && block.count > 0);
          };
          check(hasStore('playlist-cache') ? records(chunks, validChunk) : chunks === null, 'playlistChunks');
          if (head && 'chunkCount' in head.data) {
            check(Array.isArray(chunks) && head.data.chunkCount === chunks.length, 'chunkCount');
          }
        }
        for (const [store, field] of [['recently-watched', 'recentlyWatched'], ['playback-progress', 'playbackProgress']]) {
          check(data[field] === null ? legacy || !hasStore(store) : hasStore(store) && records(data[field]), field);
        }
      }
      if (current || 'parentalConfig' in data) {
        const config = data.parentalConfig;
        check(config === null || (hasStore('parental-control') && userRecord(config) && config.key === 'config'),
          'parentalConfig');
      }
      let startup: StartupBackup | undefined;
      if (current && isObject(data.channelState)) {
        const { states, reminders } = data.channelState;
        check((states === null && !hasStore('channel-state')) || (hasStore('channel-state') && records(states)),
          'channelState.states');
        check((reminders === null && !hasStore('reminders')) || (hasStore('reminders') && records(reminders)),
          'channelState.reminders');
        startup = { states, reminders };
      } else if (current || 'channelState' in data) {
        // Older core backups only covered selected benchmark account keys.
        const validState = (entry: unknown): entry is Keyed => isObject(entry) && isKey(entry.key)
          && (entry.record === null || (userRecord(entry.record) && entry.record.key === entry.key));
        check(data.channelState === null || (hasStore('channel-state') && records(data.channelState, validState)),
          'channelState');
      }
      let profile: ProfileBackup | undefined;
      if ('profile' in data) {
        const saved = data.profile;
        check(current && data.channelState === null && isObject(saved) && isKey(saved.accountId) && isKey(saved.epgUrl)
          && hasStore('channel-state') && records(saved.states) && hasStore('reminders') && records(saved.reminders),
          'profile');
        profile = { accountId: saved.accountId, epgUrl: saved.epgUrl, states: saved.states, reminders: saved.reminders };
        startup = profile;
      }

      const cleanupStores = ['epg-cache', 'catalog-cache'];
      const optionalStores = [
        'playlist-cache',
        'recently-watched',
        'playback-progress',
        'cache-meta',
        'parental-control',
        'channel-state',
      ];
      for (const store of optionalStores) {
        if (db.objectStoreNames.contains(store)) cleanupStores.push(store);
      }
      if (startup && startup.reminders) cleanupStores.push('reminders');
      const has = (store: string) => cleanupStores.indexOf(store) >= 0;
      const cleanupTx = db.transaction(cleanupStores, 'readwrite');
      const restored = transactionDone(cleanupTx);
      try {
        const fixture = profile || options;
        cleanupTx.objectStore('epg-cache').delete(fixture.epgUrl);
        const catalog = cleanupTx.objectStore('catalog-cache');
        const prefix = fixture.accountId + '|';
        catalog.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'));
        catalog.delete(IDBKeyRange.bound([prefix], [prefix + '\uffff']));
        if (!settingsOnly && has('playlist-cache')) {
          const playlist = cleanupTx.objectStore('playlist-cache');
          if (Array.isArray(data.playlistChunks)) {
            playlist.delete(IDBKeyRange.bound(`${playlistKey}#`, `${playlistKey}#\uffff`));
            for (const chunk of data.playlistChunks) playlist.put(chunk);
          }
          if (data.playlistCache) playlist.put(data.playlistCache);
          else playlist.delete(savedPlaylistKey);
        }
        if (has('parental-control') && 'parentalConfig' in data) {
          const parental = cleanupTx.objectStore('parental-control');
          if (data.parentalConfig) parental.put(data.parentalConfig);
          else parental.delete('config');
        }
        if (startup && startup.states) {
          const states = cleanupTx.objectStore('channel-state');
          states.clear();
          for (const record of startup.states) states.put(record);
        } else if (has('channel-state') && Array.isArray(data.channelState)) {
          const states = cleanupTx.objectStore('channel-state');
          for (const entry of data.channelState) {
            if (entry.record) states.put(entry.record);
            else states.delete(entry.key);
          }
        }
        if (startup && startup.reminders) {
          const reminders = cleanupTx.objectStore('reminders');
          reminders.clear();
          for (const record of startup.reminders) reminders.put(record);
        }
        // The app rebuilds its cache accounting from what is stored, Search
        // indexes dropped, once the entry index is gone.
        if (!settingsOnly && has('cache-meta')) cleanupTx.objectStore('cache-meta').delete('entry-index');
        if (Array.isArray(data.recentlyWatched)) {
          const recent = cleanupTx.objectStore('recently-watched');
          recent.clear();
          for (const record of data.recentlyWatched) recent.put(record);
        }
        if (Array.isArray(data.playbackProgress)) {
          const progress = cleanupTx.objectStore('playback-progress');
          progress.clear();
          for (const record of data.playbackProgress) progress.put(record);
        }
      } catch (error) {
        try {
          cleanupTx.abort();
        } catch (abortError) {
          // Already finished; its outcome is reported below.
        }
        await restored.catch(() => {});
        throw error;
      }
      await restored;

      localStorage.clear();
      for (const key of Object.keys(storage)) localStorage.setItem(key, storage[key]);
      const backupStore = current ? 'user-meta' : 'catalog-cache';
      const backupTx = db.transaction(backupStore, 'readwrite');
      if (current) backupTx.objectStore(backupStore).delete([options.backupKey, 'timeline']);
      backupTx.objectStore(backupStore).delete(options.backupKey);
      await transactionDone(backupTx);
      return { restored: true };
    } finally {
      db.close();
    }
}

// Has the app rebuild its cache accounting from the stored records, with
// the benchmark bundle's copy of its storage code, before the app starts, so
// no timed suite pays for the rebuild. Needs the bundle installed.
export async function rebuildBenchmarkCacheAccounting() {
  const api = window.__IPTV_BENCHMARK__;
  if (!api || !api.rebuildCacheAccounting) throw new Error('The benchmark bundle is not installed');
  const total = await api.rebuildCacheAccounting();
  // A pristine cache publishes its index only on the first record write.
  if (total.entries === 0 && total.bytes === 0) return total;
  const marker = await new Promise((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const read = db.transaction('cache-meta', 'readonly').objectStore('cache-meta').get('entry-index');
      read.onerror = () => reject(read.error);
      read.onsuccess = () => {
        db.close();
        resolve(read.result);
      };
    };
  });
  if (!marker) throw new Error('The app did not rebuild its cache accounting');
  return total;
}
