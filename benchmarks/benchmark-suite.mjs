import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { CACHE_FORMAT, PACKED_EPG_FORMAT, PLAYLIST_CACHE_KEY } from '../src/services/idb-schema.ts';
import { formatUrlHost, resolveLocalAddress } from './benchmark-shared.mjs';

export const FIXTURE_FORMATS = {
  playlistKey: PLAYLIST_CACHE_KEY,
  epgFormat: PACKED_EPG_FORMAT,
  catalogFormat: CACHE_FORMAT.catalog,
};

// Shared fixture, measurement, and assertion functions used by both runners.
// Browser functions run inside the app page via `fn.toString()`, so those
// functions must stay self-contained and must not close over Node APIs.

export async function measureFixtureSetup(options, io) {
  await io.installParserBundle();
  const started = Date.now();
  await io.evaluate(installBenchmarkFixture, options);
  return Date.now() - started;
}

export async function installBenchmarkFixture(options) {
    const { playlistKey, epgFormat } = options;
    if (!playlistKey || !epgFormat) throw new Error('Missing playlist or guide cache format');
    if (!Number.isSafeInteger(options.catalogFormat)) throw new Error('Missing catalog cache format');
    const writer = window.__IPTV_BENCHMARK__?.putCatalogRecord;
    if (!options.profilePlaylist && !writer) throw new Error('Missing benchmark catalog writer');
    const playlistRange = () => IDBKeyRange.bound(`${playlistKey}#`, `${playlistKey}#\uffff`);
    const openDb = () => new Promise((resolve, reject) => {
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
    const requestValue = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const transactionDone = (tx) => new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    const cacheRecord = (
      store,
      category,
      value,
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
      record.byteSize = new TextEncoder().encode(JSON.stringify(record)).byteLength;
      return record;
    };

    const db = await openDb();
    const backupStores = ['catalog-cache', 'user-meta'];
    const existingTx = db.transaction(backupStores, 'readonly');
    const [userBackup, legacyBackup] = await Promise.all([
      requestValue(existingTx.objectStore('user-meta').get(options.backupKey)),
      requestValue(existingTx.objectStore('catalog-cache').get(options.backupKey)),
    ]);
    const existing = userBackup || legacyBackup;
    // `keepBackup` installs the fixture again over a run's own state and keeps
    // the backup the first install took of the device.
    if (options.keepBackup) {
      if (!existing || !existing.data) {
        db.close();
        throw new Error('No benchmark backup to keep for the second fixture install');
      }
      if (Boolean(existing.data.profile) !== Boolean(options.profilePlaylist)
        || (options.profilePlaylist && existing.data.profile.accountId !== options.accountId)) {
        db.close();
        throw new Error('The pending backup belongs to a different fixture');
      }
    } else if (existing) {
      db.close();
      throw new Error(
        'An interrupted TV benchmark backup exists. Run npm run benchmark:tv:cleanup first.',
      );
    }

    let playlistChunks = options.keepBackup ? existing.data.playlistChunks || null : null;
    if (!options.keepBackup) {
      const backup = {};
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (key !== null) backup[key] = localStorage.getItem(key);
      }
      let playlistCache = null;
      if (db.objectStoreNames.contains('playlist-cache')) {
        const playlistTx = db.transaction('playlist-cache', 'readonly');
        const playlistStore = playlistTx.objectStore('playlist-cache');
        [playlistCache, playlistChunks] = await Promise.all([
          requestValue(playlistStore.get(playlistKey)),
          requestValue(playlistStore.getAll(playlistRange())),
        ]);
        playlistCache = playlistCache || null;
      }
      let recentlyWatched = null;
      if (db.objectStoreNames.contains('recently-watched')) {
        const recentTx = db.transaction('recently-watched', 'readonly');
        recentlyWatched = await requestValue(
          recentTx.objectStore('recently-watched').getAll(),
        );
      }
      let playbackProgress = null;
      if (db.objectStoreNames.contains('playback-progress')) {
        const progressTx = db.transaction('playback-progress', 'readonly');
        playbackProgress = await requestValue(
          progressTx.objectStore('playback-progress').getAll(),
        );
      }
      // The records the app keeps for the benchmark's own accounts, such as
      // a Live-category snapshot, which cleanup puts back as they were.
      let channelState = null;
      let profile = null;
      if (options.profilePlaylist) {
        // Startup can prune other accounts' snapshots, and the advanced clock can expire reminders.
        const tx = db.transaction(['channel-state', 'reminders'], 'readonly');
        const [states, reminders] = await Promise.all([
          requestValue(tx.objectStore('channel-state').getAll()),
          requestValue(tx.objectStore('reminders').getAll()),
        ]);
        profile = { accountId: options.accountId, epgUrl: options.epgUrl, states, reminders };
      } else if (options.channelStateKeys && db.objectStoreNames.contains('channel-state')) {
        const stateTx = db.transaction('channel-state', 'readonly');
        const states = stateTx.objectStore('channel-state');
        channelState = await Promise.all(options.channelStateKeys.map(async (key) => ({
          key,
          record: (await requestValue(states.get(key))) || null,
        })));
      }
      const hasParental = db.objectStoreNames.contains('parental-control');
      // The device's own Parental Controls record is read, backed up, and removed
      // in one transaction, so no suite runs behind the user's PIN or locks and
      // a concurrent app write can't slip between the read and the delete. The
      // pending-backup check repeats here so a concurrent install can't replace
      // the backup with an already-emptied parental store.
      const backupTx = db.transaction(
        hasParental ? [...backupStores, 'parental-control'] : backupStores,
        'readwrite',
      );
      let pendingBackup = false;
      const putBackup = (parentalConfig) => backupTx.objectStore('user-meta').put({
        key: options.backupKey,
        data: {
          localStorage: backup,
          playlistCache,
          playlistChunks,
          recentlyWatched,
          playbackProgress,
          parentalConfig,
          channelState,
          ...(profile && { profile }),
        },
      });
      const backupParental = () => {
        if (!hasParental) {
          putBackup(null);
          return;
        }
        const parental = backupTx.objectStore('parental-control');
        const read = parental.get('config');
        read.onsuccess = () => {
          putBackup(read.result || null);
          parental.delete('config');
        };
      };
      const userMarker = backupTx.objectStore('user-meta').get(options.backupKey);
      const legacyMarker = backupTx.objectStore('catalog-cache').get(options.backupKey);
      legacyMarker.onsuccess = () => {
        if (userMarker.result || legacyMarker.result) {
          pendingBackup = true;
          backupTx.abort();
          return;
        }
        backupParental();
      };
      try {
        await transactionDone(backupTx);
      } catch (error) {
        db.close();
        if (pendingBackup) {
          throw new Error(
            'An interrupted TV benchmark backup exists. Run npm run benchmark:tv:cleanup first.',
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
          'recently-watched', 'playback-progress', 'channel-state', 'reminders',
        ], 'readwrite');
        const playlist = tx.objectStore('playlist-cache');
        playlist.delete(playlistKey);
        playlist.delete(playlistRange());
        const prefix = options.accountId + '|';
        const catalog = tx.objectStore('catalog-cache');
        catalog.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'));
        catalog.delete(IDBKeyRange.bound([prefix], [prefix + '\uffff']));
        tx.objectStore('epg-cache').delete(options.epgUrl);
        if (options.keepBackup && existing.data.profile.epgUrl !== options.epgUrl) {
          // The fixture server can bind a new port between profiles.
          tx.objectStore('epg-cache').delete(existing.data.profile.epgUrl);
          existing.data.profile.epgUrl = options.epgUrl;
          tx.objectStore('user-meta').put(existing);
        }
        tx.objectStore('cache-meta').delete('entry-index');
        for (const name of ['recently-watched', 'playback-progress', 'channel-state', 'reminders']) {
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
      const first = playlistChunks && playlistChunks[0] && playlistChunks[0].channels[0];
      firstUrl = (first && first.url) || firstUrl;
    } catch {
      // Keep the synthetic fallback.
    }
    localStorage.clear();
    const channels = Array.from({ length: options.scale }, (_, index) => ({
      ...(index < 2 ? { id: `ch${String(index)}` } : {}),
      name: index === options.scale - 1 ? 'RareChannelNeedle' : `Channel ${String(index)}`,
      logo: index < 12
        ? `data:image/png;name=${String(index)};base64,`
          + 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42Y'
          + 'AAAAASUVORK5CYII='
        : '',
      group: index === 0 ? 'Small Group' : `Group ${String(index % 100)}`,
      url: index === 0 ? firstUrl : `http://host/${String(index)}`,
      playlistIds: [options.accountId],
    }));
    const fnv1a = (value) => {
      let hash = 0x811c9dc5;
      for (let index = 0; index < value.length; index++) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
      }
      return (hash >>> 0).toString(16).padStart(8, '0');
    };
    const recentLive = [];
    const catchupProgress = {};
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
    const epgChannels = {};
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
      'epg-cache',
      'catalog-cache',
      'playlist-cache',
      'playback-progress',
      'recently-watched',
    ];
    const fixtureTx = db.transaction(fixtureStores, 'readwrite');
    // The app's packed guide format, as it writes the cache
    // itself; a plain object guide would time a legacy read instead.
    const packBlocks = (entries, perBlock, weight) => {
      const blocks = [];
      let block = [];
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
    const flatPrograms = (list) => {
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
    fixtureTx.objectStore('epg-cache').put(cacheRecord('epg-cache', 'epg', {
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
        programmes: packBlocks(
          [['ch0', flatPrograms(programs)], ['ch1', flatPrograms(transitionPrograms)]],
          500,
          (entry) => entry[1].length / 6,
        ),
      },
    }));
    // The app's chunked playlist format: a head that counts the channels and
    // chunk records of them (src/services/playlist-chunks.ts).
    const playlistRecord = cacheRecord('playlist-cache', 'playlist', {
      key: playlistKey,
      timestamp: Date.now(),
      data: {
        sourceSignature: (sourceHash >>> 0).toString(16),
        channels,
        epgSources,
        timestamp: Date.now(),
      },
    });
    const playlistStore = fixtureTx.objectStore('playlist-cache');
    playlistStore.delete(playlistRange());
    let chunkCount = 0;
    for (let start = 0; start < channels.length; chunkCount++) {
      const end = start + (chunkCount ? 8000 : 2000);
      playlistStore.put({
        key: `${playlistKey}#${String(1000000 + chunkCount).slice(1)}`,
        timestamp: playlistRecord.timestamp,
        channels: channels.slice(start, end),
      });
      start = end;
    }
    const { channels: _channels, ...playlistHead } = playlistRecord.data;
    playlistStore.put({
      ...playlistRecord,
      data: { ...playlistHead, chunkCount, channelCount: channels.length },
    });
    const catalog = fixtureTx.objectStore('catalog-cache');
    // The grid and Search both require the production layout above their respective thresholds.
    const put = (suffix, data, state) => writer(catalog, cacheRecord('catalog-cache', 'catalog', {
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
  await new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve();
    request.onblocked = () => reject(new Error('Benchmark database rebuild was blocked'));
  });
  await new Promise((resolve, reject) => {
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

export function buildM3UFixture(scale) {
  const lines = ['#EXTM3U'];
  for (let index = 0; index < scale; index++) {
    lines.push(
      `#EXTINF:-1 tvg-id="ch${String(index)}" group-title="Group ${String(index % 100)}",Channel ${String(index)}`,
      `http://host/${String(index)}`,
    );
  }
  return lines.join('\n');
}

export function installColdLoadFixture(options) {
  localStorage.setItem('iptv_playlists', JSON.stringify([{
    id: options.accountId,
    name: 'Benchmark',
    url: options.url,
    source: 'url',
  }]));
  localStorage.removeItem('iptv_selectedXtream');
  localStorage.removeItem('iptv_cached_playlist');
  localStorage.removeItem('iptv_epg_sources');
  return { playlists: 1 };
}

// A newer app shows Live at once and fills its list under the tab bar's
// progress; an older one shows Live only once the whole list has loaded and
// has no progress bar, so the same wait means "the whole list is ready".
export async function waitForPlaylistLoaded(options = {}) {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (document.querySelector('#view-channels:not(.hidden) .channel-main .channel-item')
        && !document.querySelector('.tab-bar-progress.active')) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for the playlist to finish loading');
}

// Work the app defers past a usable list (restoring the cached guide) can
// stall the first interaction, so it is measured here and the hover sample
// waits for it, rather than racing it.
export async function waitForStartupSettled(options = {}) {
  const quietMs = options.quietMs ?? 1000;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const started = performance.now();
  const tasks = [];
  let observer = null;
  try {
    observer = new PerformanceObserver((list) => {
      list.getEntries().forEach((entry) => tasks.push(entry));
    });
    observer.observe({ entryTypes: ['longtask'] });
  } catch {
    observer = null;
  }
  let lastBusy = started;
  while (performance.now() - lastBusy < quietMs) {
    if (performance.now() - started > timeoutMs) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (observer) observer.takeRecords().forEach((entry) => tasks.push(entry));
    for (const task of tasks) lastBusy = Math.max(lastBusy, task.startTime + task.duration);
  }
  observer?.disconnect();
  const round = (value) => Math.round(value * 10) / 10;
  return {
    settledMs: round(lastBusy - started),
    maxLongTaskMs: observer
      ? round(tasks.reduce((max, task) => Math.max(max, task.duration), 0))
      : null,
    longTaskTotalMs: observer
      ? round(tasks.reduce((sum, task) => sum + task.duration, 0))
      : null,
  };
}

export async function measureStartupHoverBenchmark() {
  const target = document.querySelector('.channel-main .channel-item');
  if (!target) throw new Error('Missing channel row for startup hover benchmark');
  const started = performance.now();
  target.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  const focusedSynchronously = target.classList.contains('focused');
  await new Promise((resolve) => requestAnimationFrame(resolve));
  return {
    hoverFrameMs: Math.round((performance.now() - started) * 10) / 10,
    focusedSynchronously,
    focusedAtFrame: target.classList.contains('focused'),
  };
}

export function assertStartupHoverBenchmark(report) {
  // The TV paints a hovered row at the next reconcile frame, not synchronously.
  if (!report.focusedAtFrame) {
    throw new Error('Startup hover did not focus the channel row before its next frame');
  }
  if (!Number.isFinite(report.hoverFrameMs) || report.hoverFrameMs < 0) {
    throw new Error(`Invalid startup hover frame time: ${String(report.hoverFrameMs)}`);
  }
}

export async function preparePointerBenchmark() {
  const waitFor = async (selector, timeout = 30_000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const element = document.querySelector(selector);
      if (element && !element.classList.contains('hidden')) return element;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for ${selector}`);
  };
  const live = document.querySelector('[data-section="live"]');
  if (!live) throw new Error('Missing Live section for pointer benchmark');
  const liveRect = live.getBoundingClientRect();
  live.dispatchEvent(new MouseEvent('click', {
    clientX: liveRect.left + liveRect.width / 2,
    clientY: liveRect.top + liveRect.height / 2,
    bubbles: true,
  }));
  await waitFor('#view-channels:not(.hidden)');
  const target = document.querySelector('.group-item[data-group="source:Group 1"]');
  if (!target) throw new Error('Missing large group for pointer benchmark');
  const eventNames = [
    'pointerdown',
    'mousedown',
    'pointerup',
    'mouseup',
    'click',
  ];
  window.__IPTV_POINTER_EVENTS__ = [];
  for (const name of eventNames) {
    document.addEventListener(name, (event) => {
      const eventTarget = event.target instanceof Element
        ? event.target.closest('.group-item[data-group="source:Group 1"]')
        : null;
      if (eventTarget) {
        window.__IPTV_POINTER_EVENTS__.push({
          name,
          trusted: event.isTrusted,
        });
      }
    }, { capture: true, once: true });
  }
  const rect = target.getBoundingClientRect();
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
  };
}

export async function inspectPointerBenchmark() {
  await new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const totalSize = parseFloat(
    document.querySelector('.channel-list-spacer')?.style.height || '0',
  );
  return {
    events: window.__IPTV_POINTER_EVENTS__ || [],
    activeGroup: document.querySelector(
      '.group-item.active[data-group="source:Group 1"]',
    ) !== null,
    channels: Math.round(totalSize / 88),
    rendered: document.querySelectorAll('.channel-main .channel-item').length,
    documentAlive: document.documentElement.isConnected,
  };
}

export function assertPointerBenchmark(report, scale) {
  const expectedEvents = [
    'pointerdown',
    'mousedown',
    'pointerup',
    'mouseup',
    'click',
  ];
  const actualEvents = report.events.map((event) => event.name);
  if (JSON.stringify(actualEvents) !== JSON.stringify(expectedEvents)) {
    throw new Error(`Pointer event sequence mismatch: ${JSON.stringify(actualEvents)}`);
  }
  if (report.events.some((event) => !event.trusted)) {
    throw new Error('Pointer benchmark did not receive trusted browser input');
  }
  if (!report.activeGroup || report.channels !== Math.ceil((scale - 1) / 100)
      || report.rendered < 1) {
    throw new Error('Pointer activation did not select the large channel group');
  }
  if (!report.documentAlive) throw new Error('App document terminated during pointer benchmark');
}

// Restores what the fixture replaced from its backup. It runs in the app's
// stopped document, which has none of the app's polyfills, so it keeps to
// plain syntax and APIs. The stores are restored in one transaction, which a
// failure while queuing it aborts; localStorage follows once it commits, and
// only then does the backup go, so a failure leaves the backup for a retry.
// The app rebuilds its cache accounting on its next start.
export async function cleanupBenchmarkFixture(options) {
    const { playlistKey } = options;
    if (!playlistKey) throw new Error('Missing playlist cache key');
    const openDb = () => new Promise((resolve, reject) => {
      const request = indexedDB.open('iptv');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    const requestValue = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    // A failed request reaches the transaction before tx.error is set, so the
    // transaction's abort reports it, with the request's error if need be.
    const transactionDone = (tx) => new Promise((resolve, reject) => {
      let requestError = null;
      tx.oncomplete = () => resolve();
      tx.onerror = (event) => {
        if (!requestError && event && event.target) requestError = event.target.error;
      };
      tx.onabort = () => reject(tx.error || requestError || new Error('The restore was aborted'));
    });

    const db = await openDb();
    try {
      const hasStore = name => db.objectStoreNames.contains(name);
      const backupStores = ['user-meta', 'catalog-cache'].filter(hasStore);
      if (!backupStores.length) return { restored: false };
      const readTx = db.transaction(backupStores, 'readonly');
      const readBackup = name => hasStore(name) && requestValue(readTx.objectStore(name).get(options.backupKey));
      const [current, legacy] = await Promise.all([readBackup('user-meta'), readBackup('catalog-cache')]);
      // The fixture never writes before the backup commits. Matching keys alone prove nothing.
      if (!current && !legacy) return { restored: false };
      const check = (valid, field) => {
        if (!valid) throw new Error(`Invalid benchmark backup: ${field}`);
      };
      const isObject = value => Object.prototype.toString.call(value) === '[object Object]';
      const isKey = value => typeof value === 'string' && value.length > 0;
      const userRecord = row => isObject(row) && isKey(row.key) && 'value' in row;
      const records = (rows, valid = userRecord) => {
        if (!Array.isArray(rows)) return false;
        const keys = new Set();
        for (const row of rows) {
          if (!valid(row) || keys.has(row.key)) return false;
          keys.add(row.key);
        }
        return true;
      };

      check(!(current && legacy), 'conflicting backups');
      const raw = (current || legacy).data;
      check(isObject(raw), 'data');
      // Only the earliest catalog-cache backups were bare localStorage maps.
      const settingsOnly = legacy && !('localStorage' in raw);
      const data = settingsOnly ? { localStorage: raw } : raw;
      const storage = data.localStorage;
      check(isObject(storage) && (!settingsOnly || Object.keys(storage).length > 0)
        && Object.keys(storage).every(key => typeof storage[key] === 'string'), 'localStorage');

      const savedPlaylistKey = legacy && !('playlistChunks' in data) ? 'combined' : playlistKey;
      if (!settingsOnly) {
        const head = data.playlistCache;
        check(head === null || (hasStore('playlist-cache') && isObject(head) && head.key === savedPlaylistKey
          && (isObject(head.data) || Array.isArray(head.data))), 'playlistCache');
        if (current || 'playlistChunks' in data) {
          const chunks = data.playlistChunks;
          const validChunk = chunk => {
            if (!isObject(chunk) || !isKey(chunk.key) || chunk.key.indexOf(`${playlistKey}#`) !== 0) return false;
            const block = chunk.channels;
            return Array.isArray(block) || (isObject(block) && typeof block.source === 'string'
              && Array.isArray(block.flat) && Number.isSafeInteger(block.count) && block.count > 0);
          };
          check(hasStore('playlist-cache') ? records(chunks, validChunk) : chunks === null, 'playlistChunks');
          if (head && 'chunkCount' in head.data) check(head.data.chunkCount === chunks.length, 'chunkCount');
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
      if (current || 'channelState' in data) {
        const validState = entry => isObject(entry) && isKey(entry.key)
          && (entry.record === null || (userRecord(entry.record) && entry.record.key === entry.key));
        check(data.channelState === null || (hasStore('channel-state') && records(data.channelState, validState)),
          'channelState');
      }
      if ('profile' in data) {
        const profile = data.profile;
        check(current && data.channelState === null && isObject(profile) && isKey(profile.accountId) && isKey(profile.epgUrl)
          && hasStore('channel-state') && records(profile.states) && hasStore('reminders') && records(profile.reminders),
          'profile');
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
      if (data.profile) cleanupStores.push('reminders');
      const has = (store) => cleanupStores.indexOf(store) >= 0;
      const cleanupTx = db.transaction(cleanupStores, 'readwrite');
      const restored = transactionDone(cleanupTx);
      try {
        const fixture = data.profile || options;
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
        if (data.profile) {
          const states = cleanupTx.objectStore('channel-state');
          states.clear();
          for (const record of data.profile.states) states.put(record);
          const reminders = cleanupTx.objectStore('reminders');
          reminders.clear();
          for (const record of data.profile.reminders) reminders.put(record);
        } else if (has('channel-state') && Array.isArray(data.channelState)) {
          const states = cleanupTx.objectStore('channel-state');
          for (const entry of data.channelState) {
            if (entry.record) states.put(entry.record);
            else states.delete(entry.key);
          }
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
      backupTx.objectStore(backupStore).delete(options.backupKey);
      await transactionDone(backupTx);
      return { restored: true };
    } finally {
      db.close();
    }
}

export function buildXMLTVPipelineFixture(scale) {
  const sourceChannels = Math.max(2, Math.round(scale / 25));
  const slots = Math.max(1, Math.round(scale / sourceChannels));
  const keptChannels = Math.max(1, Math.round(sourceChannels * 0.15));
  const base = Date.now() - 6 * 24 * 60 * 60 * 1000;
  const two = (value) => `0${String(value)}`.slice(-2);
  const xmltvTime = (value) => {
    const date = new Date(value);
    return `${String(date.getUTCFullYear())}${two(date.getUTCMonth() + 1)}`
      + `${two(date.getUTCDate())}${two(date.getUTCHours())}`
      + `${two(date.getUTCMinutes())}${two(date.getUTCSeconds())} +0000`;
  };
  const parts = ['<tv>'];
  for (let index = 0; index < sourceChannels; index++) {
    parts.push(
      `<channel id="ch${String(index)}"><display-name>Channel ${String(index)}</display-name>`,
      `<icon src="http://host/logo/${String(index)}.png" /></channel>`,
    );
  }
  for (let index = 0; index < sourceChannels; index++) {
    for (let slot = 0; slot < slots; slot++) {
      const start = base + slot * 20_000;
      parts.push(
        `<programme start="${xmltvTime(start)}" stop="${xmltvTime(start + 20_000)}"`,
        ` channel="ch${String(index)}"><title>Program ${String(index)}-${String(slot)}</title>`,
        `<desc>Synthetic description for slot ${String(slot)} of channel ${String(index)}, `,
        'padded to the length a real guide carries so programme bodies cost ',
        'what they cost in production.</desc>',
        `<category>Category ${String(index % 12)}</category>`,
        `<icon src="http://host/img/${String(index)}-${String(slot)}.png" /></programme>`,
      );
    }
  }
  parts.push('</tv>');
  const channelIds = [];
  const channelNames = [];
  for (let index = 0; index < keptChannels; index++) {
    if (index % 2 === 0) channelIds.push(`ch${String(index)}`);
    channelNames.push(`channel ${String(index)}`);
  }
  return { text: parts.join(''), channelIds, channelNames };
}

export function runRawParserBenchmarks(options) {
    const api = window.__IPTV_BENCHMARK__;
    if (!api) throw new Error('Benchmark parser API is unavailable');
    const round = (value) => Math.round(value * 10) / 10;
    const two = (value) => `0${String(value)}`.slice(-2);
    const xmltvTime = (value) => {
      const date = new Date(value);
      return `${String(date.getUTCFullYear())}${two(date.getUTCMonth() + 1)}`
        + `${two(date.getUTCDate())}${two(date.getUTCHours())}`
        + `${two(date.getUTCMinutes())}${two(date.getUTCSeconds())} +0000`;
    };

    const m3uLines = ['#EXTM3U'];
    for (let index = 0; index < options.scale; index++) {
      m3uLines.push(
        `#EXTINF:-1 tvg-id="ch${String(index)}" group-title="Group ${String(index % 100)}",Channel ${String(index)}`,
        `http://host/${String(index)}`,
      );
    }
    const m3uText = m3uLines.join('\n');
    let started = performance.now();
    const m3uResult = api.parseM3U(m3uText);
    const m3uDuration = performance.now() - started;

    const base = Date.now() - 6 * 24 * 60 * 60 * 1000;
    const xmltvParts = [
      '<tv><channel id="ch1"><display-name>Alpha</display-name></channel>',
    ];
    for (let index = 0; index < options.scale; index++) {
      const start = base + index * 20_000;
      xmltvParts.push(
        `<programme start="${xmltvTime(start)}" stop="${xmltvTime(start + 20_000)}" channel="ch1">`,
        `<title>Program ${String(index)}</title><desc>Description ${String(index)}</desc></programme>`,
      );
    }
    xmltvParts.push('</tv>');
    const xmltvText = xmltvParts.join('');
    started = performance.now();
    const xmltvResult = api.parseXMLTV(xmltvText);
    const xmltvDuration = performance.now() - started;

    return {
      m3u: {
        durationMs: round(m3uDuration),
        bytes: m3uText.length,
        channels: m3uResult.channels,
        groups: m3uResult.groups || 0,
      },
      xmltv: {
        durationMs: round(xmltvDuration),
        bytes: xmltvText.length,
        channels: xmltvResult.channels,
        programmes: xmltvResult.programmes || 0,
      },
    };
}

export function prepareDerivedIndexBenchmark(options) {
    const api = window.__IPTV_BENCHMARK__;
    if (!api) throw new Error('Benchmark parser API is unavailable');
    return api.prepareDerivedIndexes(options.scale);
}

export function runDerivedIndexBenchmarkSample() {
    const api = window.__IPTV_BENCHMARK__;
    if (!api) throw new Error('Benchmark parser API is unavailable');
    return api.measureDerivedIndexes();
}

export function cleanupDerivedIndexBenchmark() {
    const api = window.__IPTV_BENCHMARK__;
    if (!api) throw new Error('Benchmark parser API is unavailable');
    api.clearDerivedIndexes();
}

export async function measureDerivedIndexBenchmark(options, io) {
    const sampleCount = 5;
    const round = (value) => Math.round(value * 10) / 10;
    await io.evaluate(prepareDerivedIndexBenchmark, options);
    try {
      await io.collectGarbage();
      await io.evaluate(runDerivedIndexBenchmarkSample);
      const samples = [];
      let latest;
      for (let index = 0; index < sampleCount; index++) {
        await io.collectGarbage();
        latest = await io.evaluate(runDerivedIndexBenchmarkSample);
        samples.push(latest.durationMs);
      }
      const sorted = samples.slice().sort((a, b) => a - b);
      return {
        durationMs: round(sorted[Math.floor(sorted.length / 2)]),
        samplesMs: samples.map(round),
        channels: latest.channels,
        groups: latest.groups,
      };
    } finally {
      await io.evaluate(cleanupDerivedIndexBenchmark);
      await io.collectGarbage();
    }
}

/**
 * Build a provider-shaped guide once: many channels, realistic programme
 * bodies, and the subset of channels a playlist would keep. The feed and the
 * parse result are retained on `window` so the caller can force GC between
 * steps and attribute retained heap to each pass.
 */
export function prepareXMLTVCatalogBenchmark(options) {
    const two = (value) => `0${String(value)}`.slice(-2);
    const xmltvTime = (value) => {
      const date = new Date(value);
      return `${String(date.getUTCFullYear())}${two(date.getUTCMonth() + 1)}`
        + `${two(date.getUTCDate())}${two(date.getUTCHours())}`
        + `${two(date.getUTCMinutes())}${two(date.getUTCSeconds())} +0000`;
    };
    const sourceChannels = Math.max(2, Math.round(options.scale / 25));
    const slots = Math.max(1, Math.round(options.scale / sourceChannels));
    const keptChannels = Math.max(1, Math.round(sourceChannels * 0.15));
    const base = Date.now() - 6 * 24 * 60 * 60 * 1000;

    const parts = ['<tv>'];
    for (let index = 0; index < sourceChannels; index++) {
      parts.push(
        `<channel id="ch${String(index)}"><display-name>Channel ${String(index)}</display-name>`,
        `<icon src="http://host/logo/${String(index)}.png" /></channel>`,
      );
    }
    for (let index = 0; index < sourceChannels; index++) {
      for (let slot = 0; slot < slots; slot++) {
        const start = base + slot * 20_000;
        parts.push(
          `<programme start="${xmltvTime(start)}" stop="${xmltvTime(start + 20_000)}"`,
          ` channel="ch${String(index)}"><title>Program ${String(index)}-${String(slot)}</title>`,
          `<desc>Synthetic description for slot ${String(slot)} of channel ${String(index)}, `,
          'padded to the length a real guide carries so programme bodies cost ',
          'what they cost in production.</desc>',
          `<category>Category ${String(index % 12)}</category>`,
          `<icon src="http://host/img/${String(index)}-${String(slot)}.png" /></programme>`,
        );
      }
    }
    parts.push('</tv>');

    // Half the retained playlist carries no tvg-id, so it must match by name.
    const channelIds = [];
    const channelNames = [];
    for (let index = 0; index < keptChannels; index++) {
      if (index % 2 === 0) channelIds.push(`ch${String(index)}`);
      channelNames.push(`channel ${String(index)}`);
    }

    const state = { text: parts.join(''), channelIds, channelNames, retained: null };
    window.__IPTV_CATALOG_BENCHMARK__ = state;
    return {
      bytes: state.text.length,
      sourceChannels,
      keptChannels,
      programmes: sourceChannels * slots,
    };
}

export function runXMLTVCatalogPass(options) {
    const api = window.__IPTV_BENCHMARK__;
    const state = window.__IPTV_CATALOG_BENCHMARK__;
    if (!api || !state) throw new Error('Catalog benchmark was not prepared');
    const filter = options.filtered
      ? {
          channelIds: state.channelIds,
          channelNames: state.channelNames,
          retainChannelCatalog: true,
        }
      : undefined;
    const started = performance.now();
    const result = api.parseXMLTV(state.text, filter);
    const durationMs = performance.now() - started;
    state.retained = result.retained;
    return {
      durationMs: Math.round(durationMs * 10) / 10,
      channels: result.channels,
      catalogChannels: result.catalogChannels || result.channels,
      programmes: result.programmes || 0,
      programmesSeen: result.programmesSeen || 0,
    };
}

export async function runXMLTVPipelineTimingBenchmark(options) {
    const api = window.__IPTV_BENCHMARK__;
    if (!api) throw new Error('Parser benchmark bundle was not installed');
    let active = true;
    let frameRequest = 0;
    let previousFrame = performance.now();
    let maxFrameGapMs = 0;
    const observeFrame = (timestamp) => {
      maxFrameGapMs = Math.max(maxFrameGapMs, timestamp - previousFrame);
      previousFrame = timestamp;
      if (active) frameRequest = requestAnimationFrame(observeFrame);
    };
    frameRequest = requestAnimationFrame(observeFrame);
    let result;
    try {
      result = await api.loadXMLTV(options.url, {
        channelIds: options.channelIds,
        channelNames: options.channelNames,
        retainChannelCatalog: true,
      });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    } finally {
      active = false;
      cancelAnimationFrame(frameRequest);
    }
    return {
      durationMs: Math.round(result.durationMs * 10) / 10,
      maxFrameGapMs: Math.round(maxFrameGapMs * 10) / 10,
      channels: result.channels,
      catalogChannels: result.catalogChannels,
      programmes: result.programmes,
      programmesSeen: result.programmesSeen,
    };
}

export function startXMLTVPipelineMemoryBenchmark(options) {
    const api = window.__IPTV_BENCHMARK__;
    if (!api) throw new Error('Parser benchmark bundle was not installed');
    window.__IPTV_PIPELINE_MEMORY__ = { done: false, result: null, error: null };
    void api.profileXMLTV(options.url, {
      channelIds: options.channelIds,
      channelNames: options.channelNames,
      retainChannelCatalog: true,
    }).then((result) => {
      window.__IPTV_PIPELINE_BENCHMARK__ = result.retained;
      window.__IPTV_PIPELINE_MEMORY__ = { done: true, result, error: null };
    }).catch((error) => {
      window.__IPTV_PIPELINE_MEMORY__ = {
        done: true,
        result: null,
        error: error instanceof Error ? error.message : String(error),
      };
    });
}

export function inspectXMLTVPipelineMemoryBenchmark() {
    return window.__IPTV_PIPELINE_MEMORY__;
}

export function releaseXMLTVPipelineBenchmark() {
    window.__IPTV_PIPELINE_BENCHMARK__ = undefined;
    window.__IPTV_PIPELINE_MEMORY__ = undefined;
}

export function inspectXMLTVWorkerRunning() {
    return window.__IPTV_BENCHMARK__?.workerRunning() === true;
}

export function releaseXMLTVCatalogPass() {
    const state = window.__IPTV_CATALOG_BENCHMARK__;
    if (state) state.retained = null;
    return { released: true };
}

export function disposeXMLTVCatalogBenchmark() {
    window.__IPTV_CATALOG_BENCHMARK__ = undefined;
    return { disposed: true };
}

/**
 * Drive the catalog passes from the runner so each parse can be bracketed by a
 * forced GC and a heap reading; retained heap is the point of the filter.
 */
export async function measureXMLTVCatalogBenchmark(scale, io) {
  const meta = await io.evaluate(prepareXMLTVCatalogBenchmark, { scale });
  const pass = async (filtered) => {
    await io.collectGarbage();
    const before = await io.heapUsed();
    const result = await io.evaluate(runXMLTVCatalogPass, { filtered });
    await io.collectGarbage();
    result.retainedBytes = (await io.heapUsed()) - before;
    await io.evaluate(releaseXMLTVCatalogPass);
    return result;
  };
  const unfiltered = await pass(false);
  const filtered = await pass(true);
  await io.evaluate(disposeXMLTVCatalogBenchmark);
  await io.collectGarbage();
  return {
    bytes: meta.bytes,
    sourceChannels: meta.sourceChannels,
    keptChannels: meta.keptChannels,
    unfiltered,
    filtered,
    speedup: unfiltered.durationMs / filtered.durationMs,
    retainedHeapReductionPct: unfiltered.retainedBytes > 0
      ? (1 - filtered.retainedBytes / unfiltered.retainedBytes) * 100
      : 0,
  };
}

export async function measureXMLTVPipelineBenchmark(options, io) {
  const timed = await io.evaluate(runXMLTVPipelineTimingBenchmark, options);
  await io.collectGarbage();
  await io.delay(25);
  await io.collectGarbage();
  const stopProcessMemorySampling = io.startProcessMemorySampling
    ? await io.startProcessMemorySampling()
    : null;
  let processMemory = null;
  let memorySamples;
  let state;
  try {
    await io.collectGarbage();
    memorySamples = [await io.memoryUsed()];
    await io.evaluate(startXMLTVPipelineMemoryBenchmark, options);
    while (true) {
      await io.collectGarbage();
      memorySamples.push(await io.memoryUsed());
      state = await io.evaluate(inspectXMLTVPipelineMemoryBenchmark);
      if (state.done) break;
      await io.delay(10);
    }
    await io.collectGarbage();
    memorySamples.push(await io.memoryUsed());
  } finally {
    if (stopProcessMemorySampling) {
      processMemory = await stopProcessMemorySampling();
    }
  }
  if (state.error) throw new Error(`XMLTV memory benchmark failed: ${state.error}`);
  const total = (sample) =>
    sample.usedSize
      + (sample.embedderHeapUsedSize || 0)
      + (sample.backingStorageSize || 0);
  const totals = memorySamples.map(total);
  const startMemoryBytes = totals[0];
  const peakMemoryBytes = Math.max(...totals);
  const averageMemoryBytes = totals.reduce((sum, value) => sum + value, 0)
    / totals.length;
  const mib = (bytes) => Math.round(bytes / 1_048_576 * 100) / 100;
  await io.evaluate(releaseXMLTVPipelineBenchmark);
  await io.collectGarbage();
  await io.delay(1100);
  const workerTerminatedAfterIdle = !(await io.evaluate(inspectXMLTVWorkerRunning));
  if (!workerTerminatedAfterIdle) {
    throw new Error('XMLTV worker remained active after its idle timeout');
  }
  return {
    ...timed,
    memoryScope: 'page heap; excludes worker transient heap, includes cloned retained result',
    transientParseHeapIncluded: false,
    workerTerminatedAfterIdle,
    compressedBytes: options.compressedBytes,
    uncompressedBytes: options.uncompressedBytes,
    samples: memorySamples.length,
    startMemoryMiB: mib(startMemoryBytes),
    peakMemoryMiB: mib(peakMemoryBytes),
    averageMemoryMiB: mib(averageMemoryBytes),
    peakMemoryDeltaMiB: mib(peakMemoryBytes - startMemoryBytes),
    averageMemoryDeltaMiB: mib(averageMemoryBytes - startMemoryBytes),
    peakV8HeapMiB: mib(Math.max(...memorySamples.map(sample => sample.usedSize))),
    peakEmbedderHeapMiB: mib(Math.max(
      ...memorySamples.map(sample => sample.embedderHeapUsedSize || 0),
    )),
    peakBackingStorageMiB: mib(Math.max(
      ...memorySamples.map(sample => sample.backingStorageSize || 0),
    )),
    ...processMemory,
  };
}

async function startXMLTVBenchmarkServer(deviceIp, body, options = {}) {
  const chunkBytes = options.chunkBytes ?? 16 * 1024;
  const chunkDelayMs = options.chunkDelayMs ?? 1;
  const host = options.advertisedHost ?? await resolveLocalAddress(deviceIp);
  const server = createServer(async (request, response) => {
    if (request.url !== '/benchmark-guide.xml.gz') {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      'Access-Control-Allow-Origin': '*',
      'Content-Length': String(body.byteLength),
      'Content-Type': 'application/gzip',
    });
    for (let offset = 0; offset < body.byteLength; offset += chunkBytes) {
      if (response.destroyed) return;
      const end = Math.min(offset + chunkBytes, body.byteLength);
      if (!response.write(body.subarray(offset, end))) {
        await once(response, 'drain');
      }
      if (end < body.byteLength && chunkDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, chunkDelayMs));
      }
    }
    response.end();
  });
  server.listen(options.port ?? 0, '0.0.0.0');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('XMLTV benchmark server did not bind to a TCP port');
  }
  return {
    url: `http://${formatUrlHost(host)}:${String(address.port)}/benchmark-guide.xml.gz`,
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
}

export async function startTvRendererRssSampler(appId, intervalMs = 10) {
  const command =
    `pid=$(ps -ef | grep -- '--app-id=${appId}' | grep -v grep | awk 'NR==1{print $2}'); `
    + '[ -n "$pid" ] || exit 1; '
    + 'while [ -r "/proc/$pid/status" ]; do '
    + `awk '/^VmRSS:/{rss=$2}/^VmHWM:/{hwm=$2}END{print rss " " hwm}' `
    + '"/proc/$pid/status"; '
    + `usleep ${String(intervalMs * 1000)}; done`;
  const child = spawn(
    path.join(process.cwd(), 'scripts', 'tv.sh'),
    ['run', command],
    { detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  let errorOutput = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    errorOutput += chunk;
  });
  const started = Date.now();
  while (!/\d+\s+\d+/.test(output)) {
    if (child.exitCode !== null) {
      throw new Error(
        `TV RSS sampler exited before its first sample: ${errorOutput.trim()}`,
      );
    }
    if (Date.now() - started > 10_000) {
      process.kill(-child.pid, 'SIGTERM');
      throw new Error('Timed out waiting for the first TV RSS sample');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  let stopped = false;
  return async () => {
    if (stopped) return null;
    stopped = true;
    process.kill(-child.pid, 'SIGTERM');
    await Promise.race([
      once(child, 'close'),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    const samples = output.split('\n')
      .map((line) => line.trim().match(/^(\d+)\s+(\d+)$/))
      .filter(Boolean)
      .map((match) => ({
        rssKiB: Number(match[1]),
        highWaterKiB: Number(match[2]),
      }));
    if (samples.length === 0) {
      throw new Error(`TV RSS sampler produced no samples: ${errorOutput.trim()}`);
    }
    const mib = (kib) => Math.round(kib / 1024 * 100) / 100;
    const startRssKiB = samples[0].rssKiB;
    const peakRssKiB = Math.max(...samples.map((sample) => sample.rssKiB));
    const averageRssKiB = samples.reduce(
      (sum, sample) => sum + sample.rssKiB,
      0,
    ) / samples.length;
    return {
      rssSamples: samples.length,
      startRssMiB: mib(startRssKiB),
      peakRssMiB: mib(peakRssKiB),
      averageRssMiB: mib(averageRssKiB),
      peakRssDeltaMiB: mib(peakRssKiB - startRssKiB),
      rendererHighWaterMiB: mib(Math.max(
        ...samples.map((sample) => sample.highWaterKiB),
      )),
    };
  };
}

export async function measureHostedXMLTVPipelineBenchmark(options, io) {
  const fixture = buildXMLTVPipelineFixture(options.scale);
  const compressed = gzipSync(Buffer.from(fixture.text));
  const server = await startXMLTVBenchmarkServer(
    options.deviceIp,
    compressed,
    options,
  );
  try {
    const benchmarkOptions = {
      url: server.url,
      compressedBytes: compressed.byteLength,
      uncompressedBytes: Buffer.byteLength(fixture.text),
      channelIds: fixture.channelIds,
      channelNames: fixture.channelNames,
    };
    const benchmarkIo = {
      ...io,
      startProcessMemorySampling: () => startTvRendererRssSampler(options.appId),
    };
    return await measureXMLTVPipelineBenchmark(benchmarkOptions, benchmarkIo);
  } finally {
    await server.close();
  }
}

export async function runViewReopenCycle() {
    const waitFor = async (selector, timeout = 30_000) => {
      const started = Date.now();
      while (Date.now() - started < timeout) {
        const element = document.querySelector(selector);
        if (element && !element.classList.contains('hidden')) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out waiting for ${selector}`);
    };
    const click = (selector) => {
      const target = document.querySelector(selector);
      if (!target) throw new Error(`Missing ${selector}`);
      const rect = target.getBoundingClientRect();
      target.dispatchEvent(new MouseEvent('click', {
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
        bubbles: true,
      }));
    };
    const key = (name, code) => {
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: name,
        keyCode: code,
        bubbles: true,
      }));
    };
    const settle = () => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)));

    click('[data-section="live"]');
    await waitFor('#view-channels:not(.hidden)');
    await settle();
    // After a pointer tab click the first key only shows the parked ring;
    // the app consumes it exactly when its deferred owner holds one.
    if (document.querySelector('[data-ring-owner="deferred"] .focused-parked')) {
      key('Enter', 13);
      await settle();
    }
    key('Enter', 13);
    await waitFor('#view-player:not(.hidden)');
    if (document.querySelector('#player-osd.osd-playback:not(.hidden)')) key('Backspace', 461);
    key('Backspace', 461);
    await waitFor('#view-channels:not(.hidden)');
    key('', 403);
    await waitFor('#view-epg:not(.hidden)');
    key('Backspace', 461);
    await waitFor('#view-channels:not(.hidden)');

    click('[data-section="movies"]');
    await waitFor('#view-movies:not(.hidden)');
    click('[data-section="series"]');
    await waitFor('#view-series:not(.hidden)');
    if (document.querySelector('.tab-bar-search')?.classList.contains('expanded')) {
      click('[data-section="search"]');
      await settle();
    }
    click('[data-section="search"]');
    const searchInput = document.querySelector('.tab-bar-search-input');
    searchInput.value = 'zzzz-no-match';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor('#view-search:not(.hidden)');
    click('[data-section="live"]');
    await waitFor('#view-channels:not(.hidden)');
    await settle();
    // Retained-heap samples must exclude in-flight Search payloads and its
    // one-second shared-worker idle grace period.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    return { nodes: document.getElementsByTagName('*').length };
}

export async function installUniqueGroupFixture({ scale, playlistKey }) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const tx = db.transaction('playlist-cache', 'readwrite');
  const store = tx.objectStore('playlist-cache');
  // The head counts the channels; chunk records carry them.
  const [cached, chunks] = await Promise.all([playlistKey,
    IDBKeyRange.bound(`${playlistKey}#`, `${playlistKey}#\uffff`)].map((key, index) =>
    new Promise((resolve, reject) => {
      const request = index ? store.getAll(key) : store.get(key);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    })));
  const channels = cached && cached.data && cached.data.chunkCount === chunks.length
    ? [].concat(...chunks.map(chunk => chunk.channels))
    : [];
  if (!channels.length || channels.length !== cached.data.channelCount
      || channels.length !== scale) {
    db.close();
    throw new Error('Cannot install unique groups without the channel fixture');
  }
  for (let index = 0; index < channels.length; index++) {
    channels[index].group = `Group ${String(index)}`;
  }
  for (const chunk of chunks) store.put(chunk);
  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  return {
    channels: channels.length,
    groups: channels.length,
  };
}

export async function installM3USearchFixture({ playlistKey }) {
  const playlists = JSON.parse(localStorage.getItem('iptv_playlists') || '[]');
  if (!Array.isArray(playlists) || playlists.length !== 1) {
    throw new Error('M3U Search benchmark requires one fixture playlist');
  }
  const playlist = {
    id: playlists[0].id,
    name: playlists[0].name,
    url: 'http://host/list.m3u',
    source: 'url',
  };
  const serializedPlaylists = JSON.stringify([playlist]);
  localStorage.setItem('iptv_playlists', serializedPlaylists);
  localStorage.removeItem('iptv_selectedXtream');

  let hash = 2166136261;
  for (let index = 0; index < serializedPlaylists.length; index++) {
    hash ^= serializedPlaylists.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const sourceSignature = (hash >>> 0).toString(16);
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const tx = db.transaction('playlist-cache', 'readwrite');
  const store = tx.objectStore('playlist-cache');
  // The head counts the channels; chunk records carry them.
  const [cached, chunks] = await Promise.all([playlistKey,
    IDBKeyRange.bound(`${playlistKey}#`, `${playlistKey}#\uffff`)].map((key, index) =>
    new Promise((resolve, reject) => {
      const request = index ? store.getAll(key) : store.get(key);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    })));
  const channels = cached && cached.data && cached.data.chunkCount === chunks.length
    ? [].concat(...chunks.map(chunk => chunk.channels))
    : [];
  if (!channels.length || channels.length !== cached.data.channelCount) {
    db.close();
    throw new Error('M3U Search benchmark requires a cached playlist fixture');
  }
  cached.data.sourceSignature = sourceSignature;
  store.put(cached);
  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  return { playlists: 1 };
}

export async function runM3USearchBenchmark(options) {
  if (document.querySelector('[data-section="movies"]')
      || document.querySelector('[data-section="series"]')) {
    throw new Error('M3U Search fixture unexpectedly exposes Xtream sections');
  }
  const round = (value) => Math.round(value * 10) / 10;
  const distribution = (values) => {
    const sorted = values.slice().sort((a, b) => a - b);
    const sum = values.reduce((total, value) => total + value, 0);
    return {
      p50: round(sorted[Math.floor(sorted.length * 0.5)] || 0),
      p95: round(sorted[Math.min(
        sorted.length - 1,
        Math.floor(sorted.length * 0.95),
      )] || 0),
      max: round(sorted[sorted.length - 1] || 0),
      mean: round(sum / Math.max(1, values.length)),
    };
  };
  const waitFor = async (selector, timeout = 30_000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const element = document.querySelector(selector);
      if (element && !element.classList.contains('hidden')) return element;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for ${selector}`);
  };
  const waitForSearchQuery = async (query, timeout = 30_000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const view = document.querySelector('#view-search .search-view');
      if (view?.dataset.searchQuery === query
          && view.dataset.searchPending === 'false') return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out waiting for Search query '${query}'`);
  };
  // Waits until no stored Search index changes and the app worker has exited,
  // past the startup prewarm's idle deadline. `clear` then drops every stored
  // index, so the next open builds each one (cold); otherwise it loads them (warm).
  const settleSearchIndexes = async (clear, timeout = 120_000) => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const withStore = (mode, run) => new Promise((resolve, reject) => {
      const request = indexedDB.open('iptv');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('search-index-cache', mode);
        const pending = run(tx.objectStore('search-index-cache'));
        tx.oncomplete = () => {
          db.close();
          resolve(pending.result);
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error);
        };
      };
    });
    const workers = window.__benchmarkAppWorkers;
    const started = performance.now();
    while (performance.now() < 6_000) await sleep(250);
    let count = -1;
    let quietSince = performance.now();
    while (performance.now() - quietSince < 2_500) {
      if (performance.now() - started > timeout) {
        throw new Error('Stored Search indexes did not settle');
      }
      const next = await withStore('readonly', (store) => store.count());
      if (next !== count || (workers && workers.live > 0)) {
        count = next;
        quietSince = performance.now();
      }
      await sleep(250);
    }
    if (clear) await withStore('readwrite', (store) => store.clear());
    return count;
  };
  // Opens Search and follows the main thread until the worker index is
  // ready: wall time, the longest frame gap, Long Tasks, the time spent posting
  // `search.index` payloads, and how many source indexes the worker built
  // instead of loading them from IndexedDB.
  const measureSearchIndexBuild = async (open, timeout = 60_000) => {
    const round = (value) => Math.round(value * 10) / 10;
    let ready = false;
    const cacheFallbacks = [];
    const originalLog = console.log;
    console.log = function (...args) {
      if (args.indexOf('event=search.worker.index.ready') !== -1) ready = true;
      if (args.indexOf('event=search.worker.cache.fallback') !== -1) {
        cacheFallbacks.push(args.filter((arg) => typeof arg === 'string' && arg.indexOf('=') > 0).join(' '));
      }
      return originalLog.apply(this, args);
    };
    const workerPrototype = Worker.prototype;
    const originalPost = workerPrototype.postMessage;
    let postMs = 0;
    let posts = 0;
    const postBySource = {};
    workerPrototype.postMessage = function (message, ...rest) {
      if (!message || message.task !== 'search.index') {
        return originalPost.call(this, message, ...rest);
      }
      const started = performance.now();
      try {
        return originalPost.call(this, message, ...rest);
      } finally {
        const elapsed = performance.now() - started;
        postMs += elapsed;
        posts++;
        const payload = message.payload || {};
        ['channels', 'programmes', 'movies', 'series'].forEach((source) => {
          const cached = `cached${source[0].toUpperCase()}${source.slice(1)}`;
          if (payload[source] === undefined && payload[cached] === undefined) return;
          postBySource[source] = round((postBySource[source] || 0) + elapsed);
        });
      }
    };
    // A worker created by this open reports each source index it built.
    const ownListener = Object.prototype.hasOwnProperty.call(workerPrototype, 'addEventListener');
    const originalListen = workerPrototype.addEventListener;
    let workerStarted = false;
    let built = 0;
    let counting = true;
    workerPrototype.addEventListener = function (type, listener, ...rest) {
      if (type !== 'message') return originalListen.call(this, type, listener, ...rest);
      workerStarted = true;
      return originalListen.call(this, type, function (event) {
        const result = event.data && event.data.result;
        if (counting && result && Array.isArray(result.persist)) built += result.persist.length;
        return listener.call(this, event);
      }, ...rest);
    };
    const longTasks = [];
    let observer = null;
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        observer = new PerformanceObserver((list) => {
          list.getEntries().forEach((entry) => longTasks.push(entry));
        });
        observer.observe({ entryTypes: ['longtask'] });
      } catch {
        observer = null;
      }
    }
    let lastFrame = performance.now();
    let maxFrameGapMs = 0;
    let frames = 0;
    let measuring = true;
    const tick = (now) => {
      maxFrameGapMs = Math.max(maxFrameGapMs, now - lastFrame);
      lastFrame = now;
      frames++;
      if (measuring) requestAnimationFrame(tick);
    };
    const started = performance.now();
    lastFrame = started;
    requestAnimationFrame(tick);
    try {
      open();
      const openMs = performance.now() - started;
      while (!ready) {
        if (performance.now() - started > timeout) {
          throw new Error('Timed out waiting for the Search index');
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const readyMs = performance.now() - started;
      await new Promise((resolve) => requestAnimationFrame(() => resolve()));
      const ended = performance.now();
      maxFrameGapMs = Math.max(maxFrameGapMs, ended - lastFrame);
      if (observer) {
        observer.takeRecords().forEach((entry) => longTasks.push(entry));
      }
      const tasks = longTasks
        .filter((entry) => entry.startTime + entry.duration >= started
          && entry.startTime <= ended)
        .map((entry) => entry.duration);
      return {
        openMs: round(openMs),
        readyMs: round(readyMs),
        maxFrameGapMs: round(maxFrameGapMs),
        frames,
        longTaskCount: tasks.length,
        longTaskTotalMs: round(tasks.reduce((total, value) => total + value, 0)),
        longTaskMaxMs: round(tasks.reduce((max, value) => Math.max(max, value), 0)),
        postMs: round(postMs),
        posts,
        postBySource,
        cacheFallbacks,
        workerStarted,
        built,
      };
    } finally {
      measuring = false;
      observer?.disconnect();
      console.log = originalLog;
      workerPrototype.postMessage = originalPost;
      counting = false;
      if (ownListener) workerPrototype.addEventListener = originalListen;
      else delete workerPrototype.addEventListener;
    }
  };
  const icon = document.querySelector('[data-section="search"]');
  if (!icon) throw new Error('Missing M3U Search icon');
  const clickIcon = () => {
    const rect = icon.getBoundingClientRect();
    icon.dispatchEvent(new MouseEvent('click', {
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      bubbles: true,
    }));
  };
  await settleSearchIndexes(true);
  const indexBuild = await measureSearchIndexBuild(clickIcon);
  const initialOpenMs = indexBuild.openMs;
  clickIcon();
  const storedIndexes = await settleSearchIndexes(false);
  const indexBuildWarm = { ...await measureSearchIndexBuild(clickIcon), storedIndexes };
  const input = document.querySelector('.tab-bar-search-input');
  const openValues = [];
  for (let index = 0; index < options.querySamples; index++) {
    if (document.querySelector('.tab-bar-search')?.classList.contains('expanded')) {
      clickIcon();
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const started = performance.now();
    clickIcon();
    openValues.push(performance.now() - started);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  const queryDistribution = async (query) => {
    const values = [];
    for (let index = 0; index < options.querySamples; index++) {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await waitForSearchQuery('');
      input.value = query;
      const started = performance.now();
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await waitForSearchQuery(query);
      await new Promise((resolve) => requestAnimationFrame(() => {
        values.push(performance.now() - started);
        resolve();
      }));
    }
    return distribution(values);
  };
  input.value = 'channel';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await waitFor('#view-search:not(.hidden)');
  input.value = 'rareprogramneedle';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await waitFor('#view-search .search-program-row');
  const queries = {
    channelsBroad: await queryDistribution('channel'),
    channelsSparse: await queryDistribution('rarechannelneedle'),
    programsBroad: await queryDistribution('program'),
    programsSparse: await queryDistribution('rareprogramneedle'),
    noMatch: await queryDistribution('zzzz-no-match'),
  };
  input.value = 'rarechannelneedle';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await waitForSearchQuery('rarechannelneedle');
  const sparseSearch = {
    channels: document.querySelectorAll('.search-channel-tile').length,
    programs: 0,
  };
  input.value = 'rareprogramneedle';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await waitForSearchQuery('rareprogramneedle');
  sparseSearch.programs = document.querySelectorAll('.search-program-row').length;
  input.value = 'program';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await waitForSearchQuery('program');
  return {
    initialOpenMs,
    indexBuild,
    indexBuildWarm,
    open: distribution(openValues),
    queries,
    renderedChannels: document.querySelectorAll('.search-channel-tile').length,
    renderedPrograms: document.querySelectorAll('.search-program-row').length,
    sparseSearch,
    renderedCatalogSections: document.querySelectorAll(
      '[data-search-virtual="movies"], [data-search-virtual="series"]',
    ).length,
  };
}

// The cold open must build every source index and the warm one load them all.
// `tvQuirks`: a TV's small storage quota can leave an index unstored, so its
// warm open builds it again; that only warns.
function assertSearchIndexSamples(label, report, tvQuirks = false) {
  const cold = report.indexBuild;
  const warm = report.indexBuildWarm;
  if (!cold.workerStarted || !(cold.built > 0)) {
    throw new Error(`${label} cold Search open built ${String(cold.built)} indexes on a ${cold.workerStarted ? 'new' : 'running'} worker`);
  }
  if (!warm.workerStarted || warm.built !== 0 || !(warm.storedIndexes > 0)) {
    const message = `${label} warm Search open built ${String(warm.built)} of ${String(warm.storedIndexes)} stored indexes`;
    if (tvQuirks && warm.workerStarted) {
      console.warn(`Warning: ${message} (cold open built ${String(cold.built)})`);
      return;
    }
    throw new Error(message);
  }
}

export function assertM3USearchBenchmark(report, options = {}) {
  assertSearchIndexSamples('M3U', report, options.tvQuirks);
  if (!(report.renderedPrograms > 0 && report.renderedPrograms < 30)) {
    throw new Error(
      `M3U Search mounted ${String(report.renderedPrograms)} program rows; expected 1-29`,
    );
  }
  if (report.renderedCatalogSections !== 0) {
    throw new Error('M3U Search rendered Xtream catalog sections');
  }
  if (report.sparseSearch.channels !== 1 || report.sparseSearch.programs !== 1) {
    throw new Error('M3U Search sparse queries did not return exactly one result');
  }
}

// Prepares a freshly installed fixture for the settled Search samples.
// Every tenth channel gets a Cyrillic name; a few get a word only a
// transliteration finds (`Шорка`) or only a genre word's translation finds
// (`Футбол`). The playlist is written under a new timestamp, so no Search
// index stored for the old names matches it. The second guide channel gets
// a programme on air from an hour ago to two hours ahead (`guideTitle`),
// which Live shows once the app has restored the cached guide, and the
// guide's timestamp moves on too. Reports the guide's programme count.
// `options.now` stands in for the clock. `options.now` stands in for the clock.
export async function installMixedScriptSearchFixture(options) {
  const { playlistKey, epgFormat } = options;
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const tx = db.transaction(['playlist-cache', 'epg-cache'], 'readwrite');
  const store = tx.objectStore('playlist-cache');
  const guideStore = tx.objectStore('epg-cache');
  const read = (source, key, all = false) => new Promise((resolve, reject) => {
    const request = all ? source.getAll(key) : source.get(key);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const [cached, chunks, guide] = await Promise.all([
    read(store, playlistKey),
    read(store, IDBKeyRange.bound(`${playlistKey}#`, `${playlistKey}#\uffff`), true),
    read(guideStore, options.epgUrl),
  ]);
  const channels = cached && cached.data && cached.data.chunkCount === chunks.length
    && chunks.every(chunk => chunk.timestamp === cached.timestamp)
    ? [].concat(...chunks.map(chunk => chunk.channels))
    : [];
  const blocks = guide && guide.data && guide.data.format === epgFormat ? guide.data.programmes : null;
  if (!channels.length || channels.length !== cached.data.channelCount || !blocks) {
    db.close();
    throw new Error('Cannot install mixed-script names without the channel and guide fixture');
  }
  const expected = { shorka: [], football: [] };
  for (let index = 5; index < channels.length - 1; index += 10) {
    const name = index % 10_000 === 15 ? `Шорка ${String(index)}`
      : index % 10_000 === 25 ? `Футбол ${String(index)}` : `Канал ${String(index)}`;
    channels[index].name = name;
    if (name.startsWith('Шорка')) expected.shorka.push(index);
    if (name.startsWith('Футбол')) expected.football.push(index);
  }
  // The packed guide's programme blocks hold channel ids, each followed by
  // its programmes' six fields in a row, in start order. The needle covers
  // an hour before now to two hours after, so it stays on air through the
  // run; ch1's programmes in that window move after its last one, keeping
  // their count whatever the time of day.
  const now = options.now ?? Date.now();
  const hour = 60 * 60_000;
  const needle = [now - hour, now + 2 * hour, 'SettledGuideNeedle', '', '', ''];
  let edited = false;
  let programmes = 0;
  for (let block = 0; block < blocks.length; block++) {
    const entries = JSON.parse(blocks[block]);
    for (let index = 1; index < entries.length; index += 2) {
      if (entries[index - 1] === 'ch1') {
        const list = [];
        for (let field = 0; field < entries[index].length; field += 6) list.push(entries[index].slice(field, field + 6));
        const clear = list.filter(([start, stop]) => stop <= needle[0] || start >= needle[1]);
        const moved = list.filter(([start, stop]) => !(stop <= needle[0] || start >= needle[1]));
        let next = clear.reduce((end, [, stop]) => Math.max(end, stop), needle[1]);
        for (const programme of moved) {
          const length = programme[1] - programme[0];
          clear.push([next, next + length].concat(programme.slice(2)));
          next += length;
        }
        clear.push(needle);
        clear.sort((x, y) => x[0] - y[0]);
        entries[index] = [].concat(...clear);
        blocks[block] = JSON.stringify(entries);
        edited = true;
      }
      programmes += entries[index].length / 6;
    }
  }
  if (!edited) {
    db.close();
    throw new Error('The guide fixture has no programmes for ch1');
  }
  const timestamp = Math.max(Date.now(), cached.timestamp + 1, guide.timestamp + 1);
  cached.timestamp = timestamp;
  if (typeof cached.updatedAt === 'number') cached.updatedAt = timestamp;
  store.put(cached);
  for (const chunk of chunks) {
    chunk.timestamp = timestamp;
    store.put(chunk);
  }
  guide.timestamp = timestamp;
  if (typeof guide.updatedAt === 'number') guide.updatedAt = timestamp;
  guideStore.put(guide);
  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  return { channels: channels.length, programmes, guideTitle: needle[2], expected };
}

// Has the app rebuild its cache accounting from the stored records, with
// the benchmark bundle's copy of its storage code, before the app starts, so
// no timed suite pays for the rebuild. Needs the bundle installed.
export async function rebuildBenchmarkCacheAccounting() {
  const api = window.__IPTV_BENCHMARK__;
  if (!api || !api.rebuildCacheAccounting) throw new Error('The benchmark bundle is not installed');
  const total = await api.rebuildCacheAccounting();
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

// Runs before the app on each load: counts the app's live workers from
// its lifecycle logs and records each that failed.
export function installSettledWorkerProbe() {
  const workers = { live: 0, failures: [] };
  window.__benchmarkSettledWorkers = workers;
  const log = console.log;
  console.log = function (...args) {
    if (args.indexOf('event=worker.lifecycle.created') !== -1) workers.live++;
    if (args.indexOf('event=worker.lifecycle.terminated') !== -1) workers.live = Math.max(0, workers.live - 1);
    return log.apply(this, args);
  };
  const error = console.error;
  console.error = function (...args) {
    if (args.indexOf('event=worker.lifecycle.failed') !== -1) {
      workers.live = Math.max(0, workers.live - 1);
      workers.failures.push(args.filter((arg) => typeof arg === 'string' && arg.indexOf('=') > 0).join(' '));
    }
    return error.apply(this, args);
  };
}

// Times the ranking Search runs once typing pauses (`settled`): from the
// settled query's post to the worker until the page receives its answer,
// before the app handles it (p50/p95/…), and until the frame after that
// (`frame`). `shorka` finds only the Cyrillic spelling; `football` only a
// translated genre word. Sampling starts once Live shows the guide's
// programme on air (`options.guideTitle`) and Search's index holds every
// channel and programme; untimed probes then check the programmes and,
// with `options.catalogs`, the movies and series. Every answer must be the
// worker's success with exactly the channels in `options.expected`.
export async function runSettledSearchBenchmark(options) {
  const round = (value) => Math.round(value * 10) / 10;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const distribution = (values) => {
    const sorted = values.slice().sort((a, b) => a - b);
    const sum = values.reduce((total, value) => total + value, 0);
    return {
      p50: round(sorted[Math.floor(sorted.length * 0.5)] || 0),
      p95: round(sorted[Math.min(
        sorted.length - 1,
        Math.floor(sorted.length * 0.95),
      )] || 0),
      max: round(sorted[sorted.length - 1] || 0),
      mean: round(sum / Math.max(1, values.length)),
    };
  };
  let failed = () => null;
  // A failure is checked before each look at the condition, so a worker that
  // failed while the condition came true still fails the wait.
  const waitUntil = async (done, what, timeout = 120_000) => {
    const started = Date.now();
    for (;;) {
      const failure = failed();
      if (failure) throw new Error(failure);
      if (done()) return;
      if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${what}`);
      await sleep(25);
    }
  };
  const waitForSearchQuery = (query) => waitUntil(() => {
    const view = document.querySelector('#view-search .search-view');
    return view?.dataset.searchQuery === query && view.dataset.searchPending === 'false';
  }, `Search query '${query}'`);

  const workers = window.__benchmarkSettledWorkers;
  if (!workers) throw new Error('The settled Search worker probe is not installed');
  let unstamped = false;
  // A worker that failed fails the run, even when Search retried on a new
  // one, and from the first wait on.
  failed = () => {
    if (workers.failures.length) return `An app worker failed during the settled samples: ${workers.failures.join('; ')}`;
    return unstamped ? 'Search queried a worker started before the benchmark' : null;
  };
  await waitUntil(() => {
    const now = document.querySelector('#view-channels .channel-item[data-channel-index="1"] .channel-now');
    return !!now && now.textContent.indexOf(options.guideTitle) !== -1;
  }, 'Live to show the cached guide');

  // The answer is stamped by a listener wrapped around the app's own, so a
  // worker must start after this: the app ends an idle one within a second.
  let indexReady = null;
  const originalLog = console.log;
  console.log = function (...args) {
    if (args.indexOf('event=search.index.ready') !== -1) {
      const field = (name) => {
        const arg = args.find((value) => typeof value === 'string' && value.startsWith(`${name}=`));
        return arg ? Number(arg.slice(name.length + 1)) : -1;
      };
      indexReady = { channels: field('channels'), programmes: field('programmes') };
    }
    return originalLog.apply(this, args);
  };
  const workerPrototype = Worker.prototype;
  const originalPost = workerPrototype.postMessage;
  const ownListen = Object.prototype.hasOwnProperty.call(workerPrototype, 'addEventListener');
  const originalListen = workerPrototype.addEventListener;
  const requests = new WeakMap();
  const stamped = new WeakSet();
  let active = true;
  const queries = [];
  workerPrototype.postMessage = function (message, ...rest) {
    if (active && message && message.task === 'search.query' && message.payload) {
      if (!stamped.has(this)) unstamped = true;
      const entry = {
        query: message.payload.query,
        settled: message.payload.settled === true,
        posted: performance.now(),
        worker: this,
        answered: 0,
        frame: 0,
        data: null,
      };
      if (!requests.has(this)) requests.set(this, new Map());
      requests.get(this).set(message.id, entry);
      queries.push(entry);
    }
    return originalPost.call(this, message, ...rest);
  };
  workerPrototype.addEventListener = function (type, listener, ...rest) {
    if (type !== 'message' || typeof listener !== 'function') {
      return originalListen.call(this, type, listener, ...rest);
    }
    stamped.add(this);
    return originalListen.call(this, type, function (event) {
      const data = event.data;
      const entry = active && data && requests.get(this)?.get(data.id);
      if (entry && (data.kind === 'success' || data.kind === 'failure')) {
        entry.answered = performance.now();
        entry.data = data;
        requestAnimationFrame(() => { entry.frame = performance.now(); });
      }
      return listener.call(this, event);
    }, ...rest);
  };
  const input = document.querySelector('.tab-bar-search-input');
  const type = (value) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const answer = async (query, settled) => {
    const from = queries.length;
    let entry = null;
    await waitUntil(() => {
      entry = queries.slice(from).find((value) => value.query === query && value.settled === settled
        && value.frame) || null;
      return !!entry;
    }, `the ${settled ? 'settled ' : ''}Search answer for '${query}'`, 60_000);
    if (entry.data.kind !== 'success') {
      throw new Error(`Search query '${query}' failed: ${JSON.stringify(entry.data.error)}`);
    }
    const failure = failed();
    if (failure) throw new Error(failure);
    return entry;
  };
  const run = async (query, settled) => {
    type('');
    await waitForSearchQuery('');
    const answered = answer(query, settled);
    type(query);
    const entry = await answered;
    await waitForSearchQuery(query);
    return entry;
  };
  try {
    if (!input) throw new Error('Missing Search input');
    const icon = document.querySelector('[data-section="search"]');
    if (!icon) throw new Error('Missing Search icon');
    await waitUntil(() => workers.live === 0, 'the app worker to go idle');
    const rect = icon.getBoundingClientRect();
    icon.dispatchEvent(new MouseEvent('click', {
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      bubbles: true,
    }));
    await waitUntil(() => indexReady && indexReady.channels === options.channels, 'the Search index', 180_000);
    if (indexReady.programmes !== options.programmes) {
      throw new Error(`Search indexed ${String(indexReady.programmes)} programmes; the guide holds ${String(options.programmes)}`);
    }
    const probe = async (query, source, count) => {
      const entry = await run(query, false);
      const found = entry.data.result[source].indices.length;
      if (found !== count) {
        throw new Error(`Search found ${String(found)} ${source} for '${query}'; expected ${String(count)}`);
      }
    };
    await probe('rareprogramneedle', 'programmes', 1);
    if (options.catalogs) {
      await probe('raremovieneedle', 'movies', 1);
      await probe(`series ${String(options.channels - 1)}`, 'series', 1);
    }
    const sample = async (query) => {
      const entry = await run(query, true);
      const channels = entry.data.result.channels.indices;
      const expected = options.expected[query];
      if (JSON.stringify(channels) !== JSON.stringify(expected)) {
        throw new Error(`Settled Search ranked channels ${JSON.stringify(channels)} for '${query}'; expected ${JSON.stringify(expected)}`);
      }
      return { answerMs: entry.answered - entry.posted, frameMs: entry.frame - entry.posted, channels };
    };
    const measure = async (query) => {
      // The first ranking works out what the index keeps for it; only the ones after it count.
      await sample(query);
      const answers = [];
      const frames = [];
      let channels = null;
      for (let index = 0; index < options.querySamples; index++) {
        const timing = await sample(query);
        answers.push(timing.answerMs);
        frames.push(timing.frameMs);
        channels = timing.channels;
      }
      return { ...distribution(answers), frame: distribution(frames), channels };
    };
    const report = {
      programmes: indexReady.programmes,
      shorka: await measure('shorka'),
      football: await measure('football'),
    };
    const failure = failed();
    if (failure) throw new Error(failure);
    return report;
  } finally {
    active = false;
    console.log = originalLog;
    workerPrototype.postMessage = originalPost;
    if (ownListen) workerPrototype.addEventListener = originalListen;
    else delete workerPrototype.addEventListener;
    if (input) type('');
  }
}

export function assertSettledSearchBenchmark(label, report, fixture) {
  for (const query of ['shorka', 'football']) {
    const ranked = JSON.stringify(report[query].channels);
    const expected = JSON.stringify(fixture.expected[query]);
    if (ranked !== expected) {
      throw new Error(`${label} settled Search ranked channels ${ranked} for '${query}'; expected ${expected}`);
    }
  }
  if (report.programmes !== fixture.programmes) {
    throw new Error(`${label} settled Search indexed ${String(report.programmes)} programmes; expected ${String(fixture.programmes)}`);
  }
}

export async function runGroupBenchmark(options) {
  const round = (value) => Math.round(value * 10) / 10;
  const distribution = (values) => {
    const sorted = values.slice().sort((a, b) => a - b);
    const sum = values.reduce((total, value) => total + value, 0);
    return {
      p50: round(sorted[Math.floor(sorted.length * 0.5)] || 0),
      p95: round(sorted[Math.min(
        sorted.length - 1,
        Math.floor(sorted.length * 0.95),
      )] || 0),
      max: round(sorted[sorted.length - 1] || 0),
      mean: round(sum / Math.max(1, values.length)),
    };
  };
  const pixelSize = (selector) => {
    const element = document.querySelector(selector);
    if (!element) return '';
    const numeric = parseFloat(element.style.height);
    return `${String(Math.round(numeric)).replace(/\B(?=(\d{3})+(?!\d))/g, '_')}px`;
  };
  const waitFor = async (selector, timeout = 30_000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const element = document.querySelector(selector);
      if (element && !element.classList.contains('hidden')) return element;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for ${selector}`);
  };
  const key = (name, code) => {
    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: name,
      keyCode: code,
      bubbles: true,
    }));
  };
  const measureKeys = async (name, code) => {
    const handlerValues = [];
    const frameValues = [];
    for (let index = 0; index < options.keySamples; index++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const started = performance.now();
      key(name, code);
      handlerValues.push(performance.now() - started);
      await new Promise((resolve) => requestAnimationFrame(() => {
        frameValues.push(performance.now() - started);
        resolve();
      }));
    }
    return {
      ...distribution(handlerValues),
      frame: distribution(frameValues),
      framesOver50Ms: frameValues.filter(value => value > 50).length,
    };
  };

  const firstGroup = document.querySelector('.group-item[data-group-position="0"]');
  if (!firstGroup) throw new Error('Channel List group window is empty');
  firstGroup.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  const channelList = {
    rendered: document.querySelectorAll('.group-list .group-item').length,
    totalSize: pixelSize('.group-list-spacer'),
    navigation: await measureKeys('ArrowDown', 40),
  };

  document.querySelector('.channel-item')?.dispatchEvent(
    new CustomEvent('nav:hover', { bubbles: true }),
  );
  key('Enter', 13);
  await waitFor('#view-player:not(.hidden)');
  if (document.querySelector('#player-osd.osd-playback:not(.hidden)')) key('Backspace', 461);
  key('ArrowLeft', 37);
  await waitFor('#player-sidebar:not(.hidden)');
  key('ArrowLeft', 37);
  const sidebar = {
    rendered: document.querySelectorAll('.sidebar-group-item').length,
    totalSize: pixelSize('.sidebar-group-spacer'),
    navigation: await measureKeys('ArrowDown', 40),
  };
  key('ArrowRight', 39);
  key('Backspace', 461);
  key('Backspace', 461);
  await waitFor('#view-channels:not(.hidden)');

  key('', 403);
  await waitFor('#view-epg:not(.hidden)');
  key('ArrowLeft', 37);
  await waitFor('.epg-group-menu');
  const epg = {
    rendered: document.querySelectorAll('.epg-group-option').length,
    totalSize: pixelSize('.epg-group-options-spacer'),
    navigation: await measureKeys('ArrowDown', 40),
  };
  key('Backspace', 461);
  key('Backspace', 461);
  await waitFor('#view-channels:not(.hidden)');

  return { channelList, sidebar, epg };
}

// The Timeline needs programmes around the present on every row, which the
// main guide lacks: it times only one channel's day and a channel's three
// dates. This swaps in a timeline-shaped guide for the same 50,000 channels,
// matched by id or name: programmes from two hours before the present half
// hour to six after on every channel, lasting 30, 60, 90, or 120 minutes,
// and on the first rows 30-minute programmes from 18 hours before to 22
// after, so the window pages through filled rows. It returns the original
// record for restoreGuideTimelineFixture.
export async function installGuideTimelineFixture(options) {
  const { playlistKey } = options;
  const halfHour = 30 * 60_000;
  const present = Math.floor(Date.now() / halfHour) * halfHour;
  const pagingRows = 32;
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const requestValue = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const readTx = db.transaction(['playlist-cache', 'epg-cache'], 'readonly');
  const playlistStore = readTx.objectStore('playlist-cache');
  const [cached, chunks, original] = await Promise.all([
    requestValue(playlistStore.get(playlistKey)),
    requestValue(playlistStore.getAll(IDBKeyRange.bound(`${playlistKey}#`, `${playlistKey}#\uffff`))),
    requestValue(readTx.objectStore('epg-cache').get(options.epgUrl)),
  ]);
  const channels = cached && cached.data && cached.data.chunkCount === chunks.length
    ? [].concat(...chunks.map(chunk => chunk.channels))
    : [];
  if (!channels.length || channels.length !== cached.data.channelCount || !original) {
    db.close();
    throw new Error('The Timeline guide needs the channel and guide fixtures');
  }
  const packBlocks = (entries, perBlock, weight) => {
    const blocks = [];
    let block = [];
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
  const guideChannels = [];
  const guideProgrammes = [];
  let programmes = 0;
  channels.forEach((channel, index) => {
    const id = channel.id || `tl-${String(index)}`;
    guideChannels.push([id, channel.name, '', null]);
    const paging = index < pagingRows;
    const length = paging ? halfHour : halfHour * (1 + (index % 4));
    const from = paging ? present - 36 * halfHour : present - 4 * halfHour;
    const to = paging ? present + 44 * halfHour : present + 12 * halfHour;
    const flat = [];
    for (let start = from, slot = 0; start < to; start += length, slot++) {
      flat.push(
        start,
        start + length,
        `Show ${String(index)}-${String(slot)}`,
        `Synthetic episode ${String(slot)}`,
        '',
        '',
      );
      programmes++;
    }
    guideProgrammes.push([id, flat]);
  });
  const timestamp = Date.now();
  const tx = db.transaction('epg-cache', 'readwrite');
  tx.objectStore('epg-cache').put({
    ...original,
    timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    lastAccessedAt: timestamp,
    data: {
      format: original.data.format,
      meta: original.data.meta,
      channels: packBlocks(guideChannels, 500, () => 1),
      programmes: packBlocks(guideProgrammes, 500, (entry) => entry[1].length / 6),
    },
  });
  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  localStorage.setItem('iptv_guide_layout', JSON.stringify('timeline'));
  return { original, channels: channels.length, programmes };
}

export async function restoreGuideTimelineFixture(original) {
  localStorage.removeItem('iptv_guide_layout');
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const tx = db.transaction('epg-cache', 'readwrite');
  tx.objectStore('epg-cache').put(original);
  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}

// Expects Live shown over installGuideTimelineFixture. Every sample checks
// that its key did what it is filed under: a row move, a scroll of the rows,
// a programme move within the page, a page turn, a page of rows, or a return
// to the present page.
export async function runGuideTimelineBenchmark(options) {
  const round = (value) => Math.round(value * 10) / 10;
  const distribution = (values) => {
    const sorted = values.slice().sort((a, b) => a - b);
    const sum = values.reduce((total, value) => total + value, 0);
    return {
      p50: round(sorted[Math.floor(sorted.length * 0.5)] || 0),
      p95: round(sorted[Math.min(
        sorted.length - 1,
        Math.floor(sorted.length * 0.95),
      )] || 0),
      max: round(sorted[sorted.length - 1] || 0),
      mean: round(sum / Math.max(1, values.length)),
    };
  };
  const waitFor = async (selector, timeout = 30_000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const element = document.querySelector(selector);
      if (element && !element.classList.contains('hidden')) return element;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for ${selector}`);
  };
  const key = (name, code) => {
    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: name,
      keyCode: code,
      bubbles: true,
    }));
  };
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const KEYS = {
    down: ['ArrowDown', 40],
    up: ['ArrowUp', 38],
    left: ['ArrowLeft', 37],
    right: ['ArrowRight', 39],
    channelDown: ['PageDown', 34],
    channelUp: ['PageUp', 33],
    red: ['', 403],
  };
  const press = async (move) => {
    key(...KEYS[move]);
    await frame();
  };
  const state = () => {
    const ring = document.querySelector('#view-epg .epg-tl-focus')?.getBoundingClientRect();
    return {
      x: ring ? Math.round(ring.left) : NaN,
      y: ring ? Math.round(ring.top) : NaN,
      row: document.querySelector('#view-epg .tl-name.is-focused')?.textContent || '',
      page: Array.from(
        document.querySelectorAll('#view-epg .tl-ruler-day, #view-epg .tl-ruler-label'),
        (label) => label.textContent,
      ).join('|'),
    };
  };
  const did = {
    row: (a, b) => a.y !== b.y && a.row !== b.row && a.page === b.page,
    scroll: (a, b) => a.y === b.y && a.row !== b.row && a.page === b.page,
    cell: (a, b) => a.x !== b.x && a.y === b.y && a.row === b.row && a.page === b.page,
    page: (a, b) => a.page !== b.page && a.row === b.row,
    rows: (a, b) => a.row !== b.row && a.page === b.page,
    now: (a, b) => a.page !== b.page && a.row === b.row,
  };
  // `moves` names each sample's key; `prepare` runs unmeasured before it.
  const measure = async (label, moves, kind, prepare) => {
    const handlerValues = [];
    const frameValues = [];
    for (let index = 0; index < moves.length; index++) {
      if (prepare) await prepare();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const before = state();
      const started = performance.now();
      key(...KEYS[moves[index]]);
      handlerValues.push(performance.now() - started);
      await new Promise((resolve) => requestAnimationFrame(() => {
        frameValues.push(performance.now() - started);
        resolve();
      }));
      const after = state();
      if (!did[kind](before, after)) {
        throw new Error(
          `Timeline ${label} sample ${String(index + 1)} (${moves[index]}) did not `
            + `${kind}: ${JSON.stringify({ before, after })}`,
        );
      }
    }
    return {
      ...distribution(handlerValues),
      frame: distribution(frameValues),
      framesOver50Ms: frameValues.filter(value => value > 50).length,
    };
  };
  // Presses `move` unmeasured until one does `kind`.
  const pressUntil = async (move, kind, limit = 50) => {
    for (let index = 0; index < limit; index++) {
      const before = state();
      await press(move);
      if (did[kind](before, state())) return;
    }
    throw new Error(`Timeline ${move} never did ${kind}`);
  };
  const samples = (moves) =>
    Array.from({ length: options.keySamples }, (_, index) => moves[index % moves.length]);

  const longTasks = [];
  let observer = null;
  if (typeof PerformanceObserver !== 'undefined') {
    try {
      observer = new PerformanceObserver((list) => {
        list.getEntries().forEach((entry) => longTasks.push({
          startTime: entry.startTime,
          duration: entry.duration,
        }));
      });
      observer.observe({ entryTypes: ['longtask'] });
    } catch {
      observer = null;
    }
  }
  const started = performance.now();
  key(...KEYS.red);
  await waitFor('#view-epg .tl-row');
  const openMs = round(performance.now() - started);
  await frame();
  const finished = performance.now();
  const firstFrameMs = round(finished - started);
  if (observer) {
    observer.takeRecords().forEach((entry) => longTasks.push({
      startTime: entry.startTime,
      duration: entry.duration,
    }));
    observer.disconnect();
  }
  const openTasks = longTasks.filter(entry =>
    entry.startTime < finished && entry.startTime + entry.duration > started);
  const maxLongTaskMs = round(openTasks.length
    ? Math.max(...openTasks.map(entry => entry.duration))
    : 0);
  if (!document.querySelector('#view-epg .epg-view--timeline')) {
    throw new Error('The Guide did not open in the Timeline layout');
  }
  if (!document.querySelector('#view-epg .tl-cell')) {
    throw new Error('The Timeline opened without programmes');
  }
  const openedOn = state().row;

  const rowsInPage = await measure('row', samples(['down', 'up']), 'row');
  const cellsInPage = await measure('programme', samples(['right', 'left']), 'cell');
  await pressUntil('right', 'page');
  const pageRight = await measure('page right', samples(['right']), 'page');
  // Left turns the present page back first; on a later page it is harmless.
  const now = await measure('now', samples(['red']), 'now', () => press('left'));
  const pageLeft = await measure('page left', samples(['left']), 'page');
  await press('red');
  await pressUntil('down', 'scroll');
  const scrollDown = await measure('scroll down', samples(['down']), 'scroll');
  for (let index = 0; index < 3; index++) await press('down');
  await pressUntil('up', 'scroll');
  const scrollUp = await measure('scroll up', samples(['up']), 'scroll');
  const channelDown = await measure('channel down', samples(['channelDown']), 'rows');
  const channelUp = await measure('channel up', samples(['channelUp']), 'rows');

  const surface = document.querySelector('#view-epg .epg-tl-surface');
  const rows = surface ? Array.from(surface.querySelectorAll('.tl-row')) : [];
  const count = document.querySelector('#view-epg .epg-tl-count')?.textContent || '';
  const report = {
    openMs,
    firstFrameMs,
    maxLongTaskMs,
    openedOn,
    channels: Number(count.replace(/\D/g, '')),
    rendered: rows.length,
    shownRows: rows.filter(row => row.style.visibility !== 'hidden').length,
    cells: surface ? surface.querySelectorAll('.tl-cell').length : 0,
    nodes: document.getElementById('view-epg').getElementsByTagName('*').length,
    rows: { inPage: rowsInPage, scrollDown, scrollUp },
    programmes: { inPage: cellsInPage, pageRight, pageLeft },
    channelDown,
    channelUp,
    now,
  };
  key('Backspace', 461);
  await waitFor('#view-channels:not(.hidden)');
  return report;
}

export function assertGuideTimelineBenchmark(report, scale) {
  if (report.channels !== scale) {
    throw new Error(`Timeline counted ${String(report.channels)} channels; expected ${String(scale)}`);
  }
  if (report.openedOn !== 'Channel 0') {
    throw new Error(`Timeline opened on ${report.openedOn}; expected Channel 0`);
  }
  // About nine rows show at 1080p; the pool keeps one more on each side.
  if (!(report.shownRows > 0 && report.rendered < 30)) {
    throw new Error(`Timeline mounted ${String(report.rendered)} rows; expected 1-29`);
  }
  if (!(report.cells > report.shownRows && report.cells < 400)) {
    throw new Error(`Timeline mounted ${String(report.cells)} cells; expected 1 per row, under 400`);
  }
  if (!(report.nodes > 0 && report.nodes < 3000)) {
    throw new Error(`The Timeline Guide holds ${String(report.nodes)} nodes; expected under 3000`);
  }
}

// Expects the Parental Controls manager open on the Live source. VOD category
// index 6 is the fixture's category 13, which holds every movie.
export async function runParentalBenchmark(options) {
  const round = (value) => Math.round(value * 10) / 10;
  const distribution = (values) => {
    const sorted = values.slice().sort((a, b) => a - b);
    const sum = values.reduce((total, value) => total + value, 0);
    return {
      p50: round(sorted[Math.floor(sorted.length * 0.5)] || 0),
      p95: round(sorted[Math.min(
        sorted.length - 1,
        Math.floor(sorted.length * 0.95),
      )] || 0),
      max: round(sorted[sorted.length - 1] || 0),
      mean: round(sum / Math.max(1, values.length)),
    };
  };
  const root = document.querySelector('#view-parental-controls');
  if (!root) throw new Error('Parental Controls view is missing');
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const count = (selector) => root.querySelectorAll(selector).length;
  // A column shows its header note only once its rows have loaded.
  const loaded = (kind) => !!root.querySelector(`.parental-column-${kind} .parental-column-note`);
  const waitUntil = async (ready, name, timeout = 120_000) => {
    const started = performance.now();
    while (!ready()) {
      if (performance.now() - started > timeout) throw new Error(`Timed out waiting for ${name}`);
      await frame();
    }
  };
  const settled = () => loaded('group') && loaded('item');
  const key = (name, code) => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: name, keyCode: code, bubbles: true }));
  };
  const click = (selector) => {
    const target = root.querySelector(selector);
    if (!target) throw new Error(`Missing ${selector}`);
    target.click();
  };
  const navigate = async (samples) => {
    const handler = [];
    const frames = [];
    for (let index = 0; index < samples; index++) {
      const started = performance.now();
      key('ArrowDown', 40);
      handler.push(performance.now() - started);
      await frame();
      frames.push(performance.now() - started);
    }
    return { ...distribution(handler), frame: distribution(frames) };
  };
  const timed = async (action, ready, name) => {
    const started = performance.now();
    action();
    const handlerMs = performance.now() - started;
    await waitUntil(ready, name);
    await frame();
    return { handlerMs: round(handlerMs), readyMs: round(performance.now() - started) };
  };
  const toggle = async (restore = true) => {
    const focused = root.querySelector('[data-parental-item].focused');
    if (!focused) throw new Error('No focused parental item');
    const started = performance.now();
    key('Enter', 13);
    const handlerMs = performance.now() - started;
    await frame();
    const frameMs = performance.now() - started;
    // Restore the rule so later suites run without locks.
    if (restore) {
      key('Enter', 13);
      await frame();
    }
    return { handlerMs: round(handlerMs), frameMs: round(frameMs) };
  };
  const mounted = () => ({
    groups: count('[data-parental-group]'),
    items: count('[data-parental-item]'),
    groupExtent: parseFloat(
      root.querySelector('[data-parental-list="group"] .parental-spacer')?.style.height || '0',
    ),
    itemExtent: parseFloat(
      root.querySelector('[data-parental-list="item"] .parental-spacer')?.style.height || '0',
    ),
  });
  const samples = options.keySamples;

  await waitUntil(settled, 'Live groups');
  const live = {};
  live.groupSelect = await timed(
    () => click('[data-parental-group="5"]'),
    () => loaded('item') && count('[data-parental-item]') > 0,
    'Live group items',
  );
  live.rendered = mounted();
  key('ArrowRight', 39);
  await frame();
  // Keep one item locked so the group stays Partly locked while navigating.
  const lockedItem = root.querySelector('[data-parental-item].focused')?.dataset.parentalItem;
  live.toggle = await toggle(false);
  live.navigation = await navigate(samples);
  for (let index = 0; index < samples; index++) {
    key('ArrowUp', 38);
    await frame();
  }
  if (root.querySelector('[data-parental-item].focused')?.dataset.parentalItem !== lockedItem) {
    throw new Error(`Expected Live item ${String(lockedItem)} focused`);
  }
  key('Enter', 13);
  await frame();
  if (root.querySelector('.parental-exception')) throw new Error('Live item lock was not restored');
  key('ArrowLeft', 37);
  await frame();
  live.groupNavigation = await navigate(samples);
  await waitUntil(settled, 'Live items after navigation');

  const vod = {};
  vod.open = await timed(
    () => click('[data-key="parental-kind:vod"]'),
    () => loaded('group'),
    'VOD categories',
  );
  await waitUntil(() => loaded('item'), 'VOD first category');
  vod.itemsSelect = await timed(
    () => click('[data-parental-group="6"]'),
    () => loaded('item') && count('[data-parental-item]') > 0,
    'VOD category items',
  );
  vod.rendered = mounted();
  key('ArrowRight', 39);
  await frame();
  vod.navigation = await navigate(samples);
  vod.toggle = await toggle();
  key('ArrowLeft', 37);
  await frame();
  vod.groupNavigation = await navigate(samples);
  // Leave only after the debounced load for the last category settles.
  await waitUntil(() => loaded('item'), 'VOD items after navigation');
  return { live, vod };
}

export function assertParentalBenchmark(report, scale) {
  const bounded = (name, value) => {
    if (!(value > 0 && value < 60)) {
      throw new Error(`Parental ${name} mounted ${String(value)} rows; expected 1-59`);
    }
  };
  bounded('Live groups', report.live.rendered.groups);
  bounded('Live items', report.live.rendered.items);
  bounded('VOD categories', report.vod.rendered.groups);
  bounded('VOD items', report.vod.rendered.items);
  if (report.vod.rendered.itemExtent !== scale * 64) {
    throw new Error(`Expected a ${String(scale * 64)}px VOD item extent, received ${String(report.vod.rendered.itemExtent)}`);
  }
  if (report.vod.rendered.groupExtent !== scale * 64) {
    throw new Error(`Expected a ${String(scale * 64)}px VOD category extent, received ${String(report.vod.rendered.groupExtent)}`);
  }
}

// The TV keeps its own Parental Controls record (PIN and locks) in the app's
// IndexedDB; the runner takes it out for the run and puts it back afterwards.
// Drops the throwaway Parental Controls record the benchmark created; the
// device's own record comes back with the fixture backup.
export async function clearParentalConfig() {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('parental-control', 'readwrite');
      tx.objectStore('parental-control').delete('config');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

// Creates a PIN through the Settings UI, as the desktop run does with Playwright.
export async function openParentalControls({ pin }) {
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const waitUntil = async (ready, name, timeout = 30_000) => {
    const started = performance.now();
    while (!ready()) {
      if (performance.now() - started > timeout) throw new Error(`Timed out waiting for ${name}`);
      await frame();
    }
  };
  const visible = (element) => !!element && element.getClientRects().length > 0;
  const required = (selector) => {
    const element = document.querySelector(selector);
    if (!element) throw new Error(`Missing ${selector}`);
    return element;
  };
  // The tab bar hit-tests the click position, so click at the element's center.
  const click = (selector) => {
    const rect = required(selector).getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    document.elementFromPoint(x, y).dispatchEvent(new MouseEvent('click', {
      bubbles: true, cancelable: true, clientX: x, clientY: y,
    }));
  };
  click('.tab-bar-item[data-section="settings"]');
  await waitUntil(() => visible(document.querySelector('#manage-parental-controls')), 'Settings');
  click('#manage-parental-controls');
  const input = () => document.querySelector('.parental-pin-prompt .parental-pin-input');
  const enter = () => {
    const field = input();
    field.value = pin;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  };
  await waitUntil(() => visible(input()), 'PIN prompt');
  enter();
  // The prompt clears the field when it asks to confirm the PIN.
  await waitUntil(() => visible(input()) && input().value === '', 'PIN confirmation');
  enter();
  await waitUntil(() => visible(document.querySelector('#view-parental-controls')), 'Parental Controls');
}

export function summarizeRetainedMemory(beforeBytes, cycleBytes) {
  const toMiB = (value) => Math.round(value / 1_048_576 * 10) / 10;
  const samplesMiB = cycleBytes.map(toMiB);
  return {
    cycles: cycleBytes.length,
    beforeMiB: toMiB(beforeBytes),
    samplesMiB,
    growthMiB: samplesMiB.length > 1
      ? Math.round((samplesMiB[samplesMiB.length - 1] - samplesMiB[0]) * 10) / 10
      : 0,
  };
}

export function assertXMLTVCatalogBenchmark(catalog) {
  if (catalog.unfiltered.channels !== catalog.sourceChannels
      || catalog.filtered.programmesSeen !== catalog.unfiltered.programmes) {
    throw new Error('Filtered XMLTV benchmark did not read the same source feed');
  }
  if (catalog.filtered.channels !== catalog.keptChannels
      || catalog.filtered.catalogChannels !== catalog.sourceChannels
      || catalog.filtered.programmes >= catalog.unfiltered.programmes) {
    throw new Error('XMLTV channel filter did not retain the expected playlist subset');
  }
  if (!(catalog.filtered.retainedBytes < catalog.unfiltered.retainedBytes)) {
    throw new Error('Filtered XMLTV parse did not reduce retained heap');
  }
}

export function assertRetainedMemory(report) {
  if (report.samplesMiB.length < 3) {
    throw new Error('Retained-memory validation requires at least three reopen cycles');
  }
  const allowance = Math.max(5, report.samplesMiB[0] * 0.05);
  if (report.growthMiB > allowance) {
    throw new Error(
      `View reopen retained ${String(report.growthMiB)} MiB; allowance is ${allowance.toFixed(1)} MiB`,
    );
  }
}

export function assertGroupBenchmarkScale(report, scale) {
  const closeTo = (actual, expected) => {
    const numeric = parseFloat(String(actual).replace(/_/g, ''));
    if (Math.abs(numeric - expected) > 32) {
      throw new Error(`Expected group extent ${String(expected)}, received ${actual}`);
    }
  };
  const bounded = (name, count) => {
    if (!(count > 0 && count < 60)) {
      throw new Error(`${name} mounted ${String(count)} group nodes; expected 1-59`);
    }
  };
  bounded('Channel List', report.channelList.rendered);
  bounded('Sidebar', report.sidebar.rendered);
  bounded('EPG', report.epg.rendered);
  closeTo(report.channelList.totalSize, (scale + 3) * 68);
  closeTo(report.sidebar.totalSize, (scale + 3) * 64);
  closeTo(report.epg.totalSize, (scale + 2) * 44);
}

export async function runBenchmarkSuites(options) {
    const watchdogIntervalMs = 100;
    let watchdogLast = performance.now();
    let watchdogMaxGapMs = 0;
    let watchdogHeartbeats = 0;
    const watchdogTimer = setInterval(() => {
      const now = performance.now();
      watchdogMaxGapMs = Math.max(watchdogMaxGapMs, now - watchdogLast);
      watchdogLast = now;
      watchdogHeartbeats++;
    }, watchdogIntervalMs);
    const round = (value) => Math.round(value * 10) / 10;
    const distribution = (values) => {
      const sorted = values.slice().sort((a, b) => a - b);
      const sum = values.reduce((total, value) => total + value, 0);
      return {
        p50: round(sorted[Math.floor(sorted.length * 0.5)] || 0),
        p95: round(sorted[Math.min(
          sorted.length - 1,
          Math.floor(sorted.length * 0.95),
        )] || 0),
        max: round(sorted[sorted.length - 1] || 0),
        mean: round(sum / Math.max(1, values.length)),
      };
    };
    const pixelSize = (selector, property) => {
      const element = document.querySelector(selector);
      if (!element) return '';
      const numeric = parseFloat(element.style[property]);
      if (!Number.isFinite(numeric)) return element.style[property] || '';
      const formatted = String(Math.round(numeric)).replace(
        /\B(?=(\d{3})+(?!\d))/g,
        '_',
      );
      return `${formatted}px`;
    };
    const waitFor = async (selector, timeout = 30_000) => {
      const started = Date.now();
      while (Date.now() - started < timeout) {
        const element = document.querySelector(selector);
        if (element && !element.classList.contains('hidden')) return element;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out waiting for ${selector}`);
    };
    const key = (name, code) => {
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: name,
        keyCode: code,
        bubbles: true,
      }));
    };
    const click = (selector) => {
      const target = document.querySelector(selector);
      if (!target) throw new Error(`Missing ${selector}`);
      const rect = target.getBoundingClientRect();
      target.dispatchEvent(new MouseEvent('click', {
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
        bubbles: true,
      }));
    };
    const settle = () => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const assertWindow = (selector, name) => {
      const mounted = document.querySelectorAll(selector);
      if (!mounted.length) throw new Error(`${name} virtual window is blank`);
      return mounted.length;
    };
    const activateGroup = async (group) => {
      const item = document.querySelector(`.group-item[data-group="${group}"]`);
      if (!item) throw new Error(`Missing benchmark group ${group}`);
      item.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      key('Enter', 13);
      await settle();
      return {
        group,
        rendered: assertWindow('.channel-main .channel-item', `Group ${group}`),
        totalSize: pixelSize('.channel-list-spacer', 'height'),
        channels: Math.round(
          parseFloat(
            document.querySelector('.channel-list-spacer')?.style.height || '0',
          ) / 88,
        ),
      };
    };
    const longTaskDurations = [];
    let longTaskObserver = null;
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        longTaskObserver = new PerformanceObserver((list) => {
          list.getEntries().forEach((entry) => longTaskDurations.push(entry.duration));
        });
        longTaskObserver.observe({ entryTypes: ['longtask'] });
      } catch {
        longTaskObserver = null;
      }
    }
    const measureKeys = async (name, code) => {
      const handlerValues = [];
      const frameValues = [];
      for (let i = 0; i < options.keySamples; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        const started = performance.now();
        key(name, code);
        handlerValues.push(performance.now() - started);
        await new Promise((resolve) => requestAnimationFrame(() => {
          frameValues.push(performance.now() - started);
          resolve();
        }));
      }
      return {
        ...distribution(handlerValues),
        frame: distribution(frameValues),
        framesOver50Ms: frameValues.filter(value => value > 50).length,
      };
    };
    const waitForSearchQuery = async (query, timeout = 30_000) => {
      const started = Date.now();
      while (Date.now() - started < timeout) {
        const view = document.querySelector('#view-search .search-view');
        if (view?.dataset.searchQuery === query
            && view.dataset.searchPending === 'false') return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(`Timed out waiting for Search query '${query}'`);
    };
    const queryDistribution = async (query) => {
      const input = document.querySelector('.tab-bar-search-input');
      const values = [];
      for (let i = 0; i < options.querySamples; i++) {
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await waitForSearchQuery('');
        input.value = query;
        const started = performance.now();
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await waitForSearchQuery(query);
        await new Promise((resolve) => requestAnimationFrame(() => {
          values.push(performance.now() - started);
          resolve();
        }));
      }
      return distribution(values);
    };
    const inputQueryDistribution = async (selector, query) => {
      const handlerValues = [];
      const frameValues = [];
      const waitForResult = async () => {
        const started = performance.now();
        while (performance.now() - started < 30_000) {
          const input = document.querySelector(selector);
          if (input?.dataset.searchQuery === query
              && input.dataset.searchPending === 'false') return;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error(`Timed out waiting for search input ${selector}`);
      };
      for (let i = 0; i < options.querySamples; i++) {
        let input = document.querySelector(selector);
        if (!input) throw new Error(`Missing search input ${selector}`);
        input.value = query === '' ? 'zzzz-reset' : '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const resetQuery = query === '' ? 'zzzz-reset' : '';
        while (true) {
          input = document.querySelector(selector);
          if (input?.dataset.searchQuery === resetQuery
              && input.dataset.searchPending === 'false') break;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        input = document.querySelector(selector);
        if (!input) throw new Error(`Search input disappeared ${selector}`);
        input.value = query;
        const started = performance.now();
        input.dispatchEvent(new Event('input', { bubbles: true }));
        handlerValues.push(performance.now() - started);
        await waitForResult();
        await new Promise((resolve) => requestAnimationFrame(() => {
          frameValues.push(performance.now() - started);
          resolve();
        }));
      }
      return {
        handler: distribution(handlerValues),
        frame: distribution(frameValues),
      };
    };
    // Waits until no stored Search index changes and the app worker has exited,
    // past the startup prewarm's idle deadline. `clear` then drops every stored
    // index, so the next open builds each one (cold); otherwise it loads them (warm).
    const settleSearchIndexes = async (clear, timeout = 120_000) => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const withStore = (mode, run) => new Promise((resolve, reject) => {
        const request = indexedDB.open('iptv');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('search-index-cache', mode);
          const pending = run(tx.objectStore('search-index-cache'));
          tx.oncomplete = () => {
            db.close();
            resolve(pending.result);
          };
          tx.onabort = () => {
            db.close();
            reject(tx.error);
          };
        };
      });
      const workers = window.__benchmarkAppWorkers;
      const started = performance.now();
      while (performance.now() < 6_000) await sleep(250);
      let count = -1;
      let quietSince = performance.now();
      while (performance.now() - quietSince < 2_500) {
        if (performance.now() - started > timeout) {
          throw new Error('Stored Search indexes did not settle');
        }
        const next = await withStore('readonly', (store) => store.count());
        if (next !== count || (workers && workers.live > 0)) {
          count = next;
          quietSince = performance.now();
        }
        await sleep(250);
      }
      if (clear) await withStore('readwrite', (store) => store.clear());
      return count;
    };
    // Opens Search and follows the main thread until the worker index is
    // ready: wall time, the longest frame gap, Long Tasks, the time spent posting
    // `search.index` payloads, and how many source indexes the worker built
    // instead of loading them from IndexedDB.
    const measureSearchIndexBuild = async (open, timeout = 60_000) => {
      const round = (value) => Math.round(value * 10) / 10;
      let ready = false;
      const cacheFallbacks = [];
      const originalLog = console.log;
      console.log = function (...args) {
        if (args.indexOf('event=search.worker.index.ready') !== -1) ready = true;
        if (args.indexOf('event=search.worker.cache.fallback') !== -1) {
          cacheFallbacks.push(args.filter((arg) => typeof arg === 'string' && arg.indexOf('=') > 0).join(' '));
        }
        return originalLog.apply(this, args);
      };
      const workerPrototype = Worker.prototype;
      const originalPost = workerPrototype.postMessage;
      let postMs = 0;
      let posts = 0;
      const postBySource = {};
      workerPrototype.postMessage = function (message, ...rest) {
        if (!message || message.task !== 'search.index') {
          return originalPost.call(this, message, ...rest);
        }
        const started = performance.now();
        try {
          return originalPost.call(this, message, ...rest);
        } finally {
          const elapsed = performance.now() - started;
          postMs += elapsed;
          posts++;
          const payload = message.payload || {};
          ['channels', 'programmes', 'movies', 'series'].forEach((source) => {
            const cached = `cached${source[0].toUpperCase()}${source.slice(1)}`;
            if (payload[source] === undefined && payload[cached] === undefined) return;
            postBySource[source] = round((postBySource[source] || 0) + elapsed);
          });
        }
      };
      // A worker created by this open reports each source index it built.
      const ownListener = Object.prototype.hasOwnProperty.call(workerPrototype, 'addEventListener');
      const originalListen = workerPrototype.addEventListener;
      let workerStarted = false;
      let built = 0;
      let counting = true;
      workerPrototype.addEventListener = function (type, listener, ...rest) {
        if (type !== 'message') return originalListen.call(this, type, listener, ...rest);
        workerStarted = true;
        return originalListen.call(this, type, function (event) {
          const result = event.data && event.data.result;
          if (counting && result && Array.isArray(result.persist)) built += result.persist.length;
          return listener.call(this, event);
        }, ...rest);
      };
      const longTasks = [];
      let observer = null;
      if (typeof PerformanceObserver !== 'undefined') {
        try {
          observer = new PerformanceObserver((list) => {
            list.getEntries().forEach((entry) => longTasks.push(entry));
          });
          observer.observe({ entryTypes: ['longtask'] });
        } catch {
          observer = null;
        }
      }
      let lastFrame = performance.now();
      let maxFrameGapMs = 0;
      let frames = 0;
      let measuring = true;
      const tick = (now) => {
        maxFrameGapMs = Math.max(maxFrameGapMs, now - lastFrame);
        lastFrame = now;
        frames++;
        if (measuring) requestAnimationFrame(tick);
      };
      const started = performance.now();
      lastFrame = started;
      requestAnimationFrame(tick);
      try {
        open();
        const openMs = performance.now() - started;
        while (!ready) {
          if (performance.now() - started > timeout) {
            throw new Error('Timed out waiting for the Search index');
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const readyMs = performance.now() - started;
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
        const ended = performance.now();
        maxFrameGapMs = Math.max(maxFrameGapMs, ended - lastFrame);
        if (observer) {
          observer.takeRecords().forEach((entry) => longTasks.push(entry));
        }
        const tasks = longTasks
          .filter((entry) => entry.startTime + entry.duration >= started
            && entry.startTime <= ended)
          .map((entry) => entry.duration);
        return {
          openMs: round(openMs),
          readyMs: round(readyMs),
          maxFrameGapMs: round(maxFrameGapMs),
          frames,
          longTaskCount: tasks.length,
          longTaskTotalMs: round(tasks.reduce((total, value) => total + value, 0)),
          longTaskMaxMs: round(tasks.reduce((max, value) => Math.max(max, value), 0)),
          postMs: round(postMs),
          posts,
          postBySource,
          cacheFallbacks,
          workerStarted,
          built,
        };
      } finally {
        measuring = false;
        observer?.disconnect();
        console.log = originalLog;
        workerPrototype.postMessage = originalPost;
        counting = false;
        if (ownListener) workerPrototype.addEventListener = originalListen;
        else delete workerPrototype.addEventListener;
      }
    };
    const searchOpenDistribution = async () => {
      const icon = document.querySelector('[data-section="search"]');
      const slot = document.querySelector('.tab-bar-search');
      const values = [];
      const clickIcon = () => {
        const rect = icon.getBoundingClientRect();
        icon.dispatchEvent(new MouseEvent('click', {
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
          bubbles: true,
        }));
      };
      for (let i = 0; i < options.querySamples; i++) {
        if (slot.classList.contains('expanded')) clickIcon();
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const started = performance.now();
        clickIcon();
        values.push(performance.now() - started);
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      return distribution(values);
    };

    const channelList = {
      rendered: document.querySelectorAll('#view-channels .channel-item').length,
      totalSize: pixelSize('.channel-list-spacer', 'height'),
      navigation: await measureKeys('ArrowDown', 40),
    };
    for (let i = 0; i < options.keySamples; i++) key('ArrowUp', 38);
    const channelScroller = document.querySelector('.channel-main');
    const wheelTarget = document.querySelector('.channel-main .channel-item');
    if (!wheelTarget) throw new Error('Channel List virtual window is blank before wheel scrolling');
    wheelTarget.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    channelScroller.scrollTop = 88 * 10_000;
    channelScroller.dispatchEvent(new WheelEvent('wheel', {
      deltaY: 88 * 10_000,
      bubbles: true,
    }));
    channelScroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    key('ArrowDown', 40);
    await settle();
    const wheelFocus = document.querySelector('.channel-main .channel-item.focused');
    const wheelToDpad = {
      rendered: assertWindow(
        '.channel-main .channel-item',
        'Channel List after wheel-to-D-pad',
      ),
      focusedConnected: Boolean(wheelFocus?.isConnected),
    };
    if (!wheelToDpad.focusedConnected) {
      throw new Error('Wheel-to-D-pad navigation left focus detached');
    }
    channelScroller.scrollTop = 0;
    channelScroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    await settle();
    const groupSwitchValues = [];
    const groupSwitchStates = [];
    for (let cycle = 0; cycle < 3; cycle++) {
      for (const group of ['builtin:all', 'source:Group 1', 'source:Small Group']) {
        const started = performance.now();
        groupSwitchStates.push(await activateGroup(group));
        groupSwitchValues.push(performance.now() - started);
      }
    }
    await activateGroup('builtin:all');
    const groupSwitching = {
      ...distribution(groupSwitchValues),
      states: groupSwitchStates,
    };

    const recentGroup = document.querySelector(
      '.group-item[data-group="builtin:recently-watched"]',
    );
    recentGroup.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    key('Enter', 13);
    await waitFor('.recent-item');
    // Selecting a group keeps focus on it; Right moves into its list.
    key('ArrowRight', 39);
    await settle();
    if (!document.querySelector('.recent-item.focused')) {
      throw new Error('Recently Watched did not take focus');
    }
    const recentlyWatched = {
      rendered: document.querySelectorAll('.recent-item').length,
      liveRendered: document.querySelectorAll('.recent-live').length,
      catchupRendered: document.querySelectorAll('.recent-catchup').length,
      navigation: await measureKeys('ArrowDown', 40),
    };
    const allGroup = document.querySelector('.group-item[data-group="builtin:all"]');
    allGroup.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    key('Enter', 13);
    await waitFor('.channel-item:not(.recent-item)');

    document.querySelector('.channel-item:not(.recent-item)').dispatchEvent(
      new CustomEvent('nav:hover', { bubbles: true }),
    );
    key('Enter', 13);
    await waitFor('#view-player:not(.hidden)');
    if (document.querySelector('#player-osd.osd-playback:not(.hidden)')) key('Backspace', 461);
    const sidebarStarted = performance.now();
    key('ArrowLeft', 37);
    await waitFor('#player-sidebar:not(.hidden)');
    const sidebarOpenMs = round(performance.now() - sidebarStarted);
    const initialLogoSpacers = document.querySelectorAll(
      '#player-sidebar .ch-logo-wrap[data-logo-src]',
    ).length;
    const initialLogoImages = document.querySelectorAll(
      '#player-sidebar img.ch-logo[src]',
    ).length;
    const invalidLogoImages = document.querySelectorAll(
      '#player-sidebar img.ch-logo:not([src])',
    ).length;
    const sidebarElement = document.querySelector('#player-sidebar');
    const transitionEnd = new Event('transitionend', { bubbles: true });
    Object.defineProperty(transitionEnd, 'propertyName', { value: 'transform' });
    sidebarElement.dispatchEvent(transitionEnd);
    const logoFrameValues = [];
    const logoCounts = [document.querySelectorAll(
      '#player-sidebar img.ch-logo[src]',
    ).length];
    for (let frame = 0; frame < 120; frame++) {
      const started = performance.now();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      logoFrameValues.push(performance.now() - started);
      logoCounts.push(document.querySelectorAll(
        '#player-sidebar img.ch-logo[src]',
      ).length);
      if (frame >= 23 && logoCounts[logoCounts.length - 1] >= 2) break;
    }
    let maxLogosPerFrame = 0;
    for (let index = 1; index < logoCounts.length; index++) {
      maxLogosPerFrame = Math.max(
        maxLogosPerFrame,
        logoCounts[index] - logoCounts[index - 1],
      );
    }
    const sidebar = {
      openMs: sidebarOpenMs,
      rendered: document.querySelectorAll('.sidebar-ch-item').length,
      totalSize: pixelSize('.sidebar-channel-spacer', 'height'),
      navigation: await measureKeys('ArrowDown', 40),
      logoReveal: {
        initialSpacers: initialLogoSpacers,
        initialImages: initialLogoImages,
        invalidImages: invalidLogoImages,
        revealed: logoCounts[logoCounts.length - 1],
        maxPerFrame: maxLogosPerFrame,
        frame: distribution(logoFrameValues),
      },
    };
    key('Backspace', 461);
    key('Backspace', 461);
    await waitFor('#view-channels:not(.hidden)');

    const epgLongTasks = [];
    let epgLongTaskObserver = null;
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        epgLongTaskObserver = new PerformanceObserver((list) => {
          list.getEntries().forEach((entry) => epgLongTasks.push({
            startTime: entry.startTime,
            duration: entry.duration,
          }));
        });
        epgLongTaskObserver.observe({ entryTypes: ['longtask'] });
      } catch {
        epgLongTaskObserver = null;
      }
    }
    const epgStarted = performance.now();
    key('', 403);
    await waitFor('#view-epg:not(.hidden)');
    const epgOpenMs = round(performance.now() - epgStarted);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const epgFinished = performance.now();
    const epgFirstFrameMs = round(epgFinished - epgStarted);
    if (epgLongTaskObserver) {
      epgLongTaskObserver.takeRecords()
        .forEach((entry) => epgLongTasks.push({
          startTime: entry.startTime,
          duration: entry.duration,
        }));
      epgLongTaskObserver.disconnect();
    }
    const measuredEpgLongTasks = epgLongTasks.filter(entry =>
      entry.startTime < epgFinished
        && entry.startTime + entry.duration > epgStarted);
    const epgMaxLongTaskMs = round(
      measuredEpgLongTasks.length
        ? Math.max(...measuredEpgLongTasks.map(entry => entry.duration))
        : 0,
    );
    click('#epg-channels [data-channel-idx="0"]');
    await waitFor('.epg-programme-item');
    click('#epg-channels [data-channel-idx="1"]');
    await settle();
    const epgChannelTransition = {
      selected: document.querySelector(
        '#epg-channels [data-channel-idx="1"].selected',
      ) !== null,
      renderedPrograms: assertWindow(
        '#epg-programmes .epg-programme-item',
        'EPG channel transition',
      ),
    };
    const dateItems = document.querySelectorAll('#epg-dates [data-day-index]');
    if (dateItems.length < 3) throw new Error('EPG benchmark requires three date options');
    const epgDateTitles = [];
    for (let dayIndex = 0; dayIndex < 3; dayIndex++) {
      click(`#epg-dates [data-day-index="${String(dayIndex)}"]`);
      await settle();
      epgDateTitles.push(
        document.querySelector('#epg-programmes .epg-prog-title')?.textContent?.trim() || '',
      );
    }
    if (new Set(epgDateTitles).size !== 3) {
      throw new Error('EPG date transitions did not render three distinct schedules');
    }
    click('#epg-dates [data-day-index="1"]');
    click('#epg-channels [data-channel-idx="0"]');
    await settle();
    key('ArrowRight', 39);
    const epgPrograms = {
      rendered: document.querySelectorAll('.epg-programme-item').length,
      totalSize: pixelSize(
        '#epg-programmes .epg-virtual-spacer',
        'height',
      ),
      navigation: await measureKeys('ArrowDown', 40),
    };
    key('ArrowLeft', 37);
    const epgChannels = {
      rendered: document.querySelectorAll('.epg-channel-item').length,
      totalSize: pixelSize(
        '#epg-channels .epg-virtual-spacer',
        'height',
      ),
      navigation: await measureKeys('ArrowDown', 40),
    };
    key('Backspace', 461);
    await waitFor('#view-channels:not(.hidden)');

    // Browse is open once its rails have settled; the fixture's rails are all
    // empty, so the populated category is reached through All Categories.
    const openCatalog = async (view) => {
      await waitFor(`#view-${view}:not(.hidden)`);
      await waitFor(`#view-${view} [data-all-categories]`);
      const started = Date.now();
      while (document.querySelector(`#view-${view} [data-rail-pending]`)) {
        if (Date.now() - started > 30_000) throw new Error(`${view} rails never settled`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    const openCategorySidebar = async (view) => {
      click(`#view-${view} [data-all-categories]`);
      await waitFor(`#view-${view} .catalog-sidebar-item[data-sidebar-key="side:c:13"]`);
    };

    const moviesStarted = performance.now();
    click('[data-section="movies"]');
    await openCatalog('movies');
    const moviesOpenMs = round(performance.now() - moviesStarted);
    await openCategorySidebar('movies');
    const movieCategoryRendered = document.querySelectorAll(
      '#view-movies .catalog-sidebar-slot',
    ).length;
    const movieCategoryTotalSize = pixelSize(
      '#view-movies .catalog-sidebar-track',
      'height',
    );
    const moviesGridStarted = performance.now();
    click('#view-movies .catalog-sidebar-item[data-sidebar-key="side:c:13"]');
    await waitFor('#view-movies .catalog-grid-cell');
    const movies = {
      openMs: moviesOpenMs,
      gridLoadMs: round(performance.now() - moviesGridStarted),
      categoryRendered: movieCategoryRendered,
      categoryTotalSize: movieCategoryTotalSize,
      rendered: document.querySelectorAll('#view-movies .catalog-grid-cell').length,
      totalSize: pixelSize(
        '#view-movies .catalog-grid-track',
        'height',
      ),
      navigation: await measureKeys('ArrowDown', 40),
    };

    const seriesStarted = performance.now();
    click('[data-section="series"]');
    await openCatalog('series');
    const seriesOpenMs = round(performance.now() - seriesStarted);
    await openCategorySidebar('series');
    const seriesGridStarted = performance.now();
    click('#view-series .catalog-sidebar-item[data-sidebar-key="side:c:13"]');
    await waitFor('#view-series .catalog-grid-cell');
    const seriesGridLoadMs = round(performance.now() - seriesGridStarted);
    const detailStarted = performance.now();
    click('#view-series .catalog-tile[data-item-id="s0"]');
    await waitFor('#view-series .episode-row');
    const detailLoadMs = round(performance.now() - detailStarted);
    document.querySelector('#view-series .episode-row').dispatchEvent(
      new CustomEvent('nav:hover', { bubbles: true }),
    );
    const episodes = {
      rendered: document.querySelectorAll('#view-series .episode-row').length,
      totalSize: pixelSize(
        '#view-series .series-episodes-spacer',
        'height',
      ),
      navigation: await measureKeys('ArrowDown', 40),
    };
    key('Backspace', 461);
    await waitFor('#view-series .catalog-grid');
    const series = {
      openMs: seriesOpenMs,
      gridLoadMs: seriesGridLoadMs,
      detailLoadMs,
      rendered: document.querySelectorAll('#view-series .catalog-grid-cell').length,
      totalSize: pixelSize(
        '#view-series .catalog-grid-track',
        'height',
      ),
      navigation: await measureKeys('ArrowDown', 40),
      episodes,
    };

    await settleSearchIndexes(true);
    const searchIndexBuild = await measureSearchIndexBuild(
      () => click('[data-section="search"]'),
    );
    const searchInitialOpenMs = searchIndexBuild.openMs;
    click('[data-section="search"]');
    const storedSearchIndexes = await settleSearchIndexes(false);
    const searchIndexBuildWarm = {
      ...await measureSearchIndexBuild(() => click('[data-section="search"]')),
      storedIndexes: storedSearchIndexes,
    };
    const input = document.querySelector('.tab-bar-search-input');
    input.value = 'movie';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor('#view-search:not(.hidden)');
    await waitFor(
      '#view-search [data-search-virtual="movies"] .search-virtual-rail-spacer',
    );
    input.value = 'rareprogramneedle';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor('#view-search .search-program-row');
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const searchOpen = await searchOpenDistribution();
    const queries = {
      channelsBroad: await queryDistribution('channel'),
      channelsSparse: await queryDistribution('rarechannelneedle'),
      moviesBroad: await queryDistribution('movie'),
      moviesSparse: await queryDistribution('raremovieneedle'),
      programsBroad: await queryDistribution('program'),
      programsSparse: await queryDistribution('rareprogramneedle'),
      noMatch: await queryDistribution('zzzz-no-match'),
    };
    input.value = 'rarechannelneedle';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await waitForSearchQuery('rarechannelneedle');
    const sparseCounts = {
      channels: document.querySelectorAll(
        '#view-search .search-channel-tile',
      ).length,
      movies: 0,
      programs: 0,
    };
    input.value = 'raremovieneedle';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await waitForSearchQuery('raremovieneedle');
    sparseCounts.movies = document.querySelectorAll(
      '#view-search [data-search-virtual="movies"] .catalog-tile',
    ).length;
    input.value = 'rareprogramneedle';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await waitForSearchQuery('rareprogramneedle');
    sparseCounts.programs = document.querySelectorAll(
      '#view-search .search-program-row',
    ).length;
    if (sparseCounts.channels !== 1 || sparseCounts.movies !== 1
        || sparseCounts.programs !== 1) {
      throw new Error(`Sparse search rendered unexpected counts: ${JSON.stringify(sparseCounts)}`);
    }
    input.value = 'program';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await waitForSearchQuery('program');
    const search = {
      initialOpenMs: searchInitialOpenMs,
      indexBuild: searchIndexBuild,
      indexBuildWarm: searchIndexBuildWarm,
      open: searchOpen,
      queries,
      renderedPrograms: document.querySelectorAll(
        '#view-search .search-program-row',
      ).length,
      programTotalSize: pixelSize(
        '#view-search [data-search-virtual="programmes"] .search-virtual-list-spacer',
        'height',
      ),
    };

    if (longTaskObserver) {
      longTaskObserver.takeRecords()
        .forEach((entry) => longTaskDurations.push(entry.duration));
      longTaskObserver.disconnect();
    }
    await settle();
    clearInterval(watchdogTimer);
    const stress = {
      watchdogIntervalMs,
      heartbeats: watchdogHeartbeats,
      maxEventLoopGapMs: round(watchdogMaxGapMs),
      freezeThresholdMs: 5000,
      documentAlive: document.documentElement.isConnected,
    };

    click('[data-section="live"]');
    await waitFor('#view-channels:not(.hidden)');
    const auxiliaryChannel = document.querySelector('.channel-main .channel-item');
    if (!auxiliaryChannel) throw new Error('Missing channel for auxiliary search benchmarks');
    auxiliaryChannel.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    key('Enter', 13);
    await waitFor('#view-player:not(.hidden)');
    if (document.querySelector('#player-osd.osd-playback:not(.hidden)')) key('Backspace', 461);
    key('ArrowLeft', 37);
    await waitFor('#player-sidebar:not(.hidden)');
    sidebar.search = {
      queries: {
        empty: await inputQueryDistribution('.sidebar-search-input', ''),
        broad: await inputQueryDistribution('.sidebar-search-input', 'channel'),
        sparse: await inputQueryDistribution('.sidebar-search-input', 'rarechannelneedle'),
        noMatch: await inputQueryDistribution('.sidebar-search-input', 'zzzz-no-match'),
      },
    };
    const sidebarSearchInput = document.querySelector('.sidebar-search-input');
    sidebarSearchInput.value = 'rarechannelneedle';
    sidebarSearchInput.dispatchEvent(new Event('input', { bubbles: true }));
    while (document.querySelector('.sidebar-search-input')?.dataset.searchPending === 'true') {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (document.querySelectorAll('.sidebar-ch-item').length !== 1) {
      throw new Error('Sparse Sidebar search did not render one channel');
    }
    sidebarSearchInput.value = '';
    sidebarSearchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    key('Backspace', 461);
    key('Backspace', 461);
    await waitFor('#view-channels:not(.hidden)');

    key('', 403);
    await waitFor('#view-epg:not(.hidden)');
    const epgSearch = {
      queries: {
        empty: await inputQueryDistribution('.epg-search-input', ''),
        broad: await inputQueryDistribution('.epg-search-input', 'channel'),
        sparse: await inputQueryDistribution('.epg-search-input', 'rarechannelneedle'),
        noMatch: await inputQueryDistribution('.epg-search-input', 'zzzz-no-match'),
      },
    };
    const epgSearchInput = document.querySelector('.epg-search-input');
    epgSearchInput.value = 'rarechannelneedle';
    epgSearchInput.dispatchEvent(new Event('input', { bubbles: true }));
    while (document.querySelector('.epg-search-input')?.dataset.searchPending === 'true') {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (document.querySelectorAll('.epg-channel-item').length !== 1) {
      throw new Error('Sparse EPG channel search did not render one channel');
    }
    epgSearchInput.value = '';
    epgSearchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    key('Backspace', 461);
    await waitFor('#view-channels:not(.hidden)');

    key('', 405);
    await waitFor('.edit-hints');
    const editChannel = document.querySelector('.channel-main .channel-item');
    if (!editChannel) throw new Error('Missing channel for EPG mapping benchmark');
    editChannel.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    key('Enter', 13);
    click('[data-epg-action]');
    await waitFor('.epg-mapping-search');
    const epgMapping = {
      queries: {
        empty: await inputQueryDistribution('.epg-mapping-search', ''),
        broad: await inputQueryDistribution('.epg-mapping-search', 'guide'),
        sparse: await inputQueryDistribution('.epg-mapping-search', 'rareguideneedle'),
        noMatch: await inputQueryDistribution('.epg-mapping-search', 'zzzz-no-match'),
      },
    };
    const sparseMappingInput = document.querySelector('.epg-mapping-search');
    sparseMappingInput.value = 'rareguideneedle';
    sparseMappingInput.dispatchEvent(new Event('input', { bubbles: true }));
    while (document.querySelector('.epg-mapping-search')?.dataset.searchPending === 'true') {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (document.querySelectorAll('.epg-mapping-option[data-epg-channel]').length !== 2) {
      throw new Error('Sparse EPG mapping search did not render auto plus one candidate');
    }
    key('Backspace', 461);
    key('Backspace', 461);
    await waitFor('#view-channels:not(.hidden)');
    return {
      channelList,
      recentlyWatched,
      sidebar,
      epg: {
        openMs: epgOpenMs,
        firstFrameMs: epgFirstFrameMs,
        maxLongTaskMs: epgMaxLongTaskMs,
        mapping: epgMapping,
        search: epgSearch,
        channelList: epgChannels.navigation,
        programList: epgPrograms.navigation,
        renderedChannels: epgChannels.rendered,
        renderedPrograms: epgPrograms.rendered,
        channelTotalSize: epgChannels.totalSize,
        programTotalSize: epgPrograms.totalSize,
      },
      movies,
      series,
      search: { xtream: search },
      interactions: {
        wheelToDpad,
        groupSwitching,
        epgChannelTransition,
        epgDateTitles,
        sparseSearch: sparseCounts,
      },
      stress,
      longTasks: {
        count: longTaskDurations.length,
        totalMs: round(longTaskDurations.reduce((total, value) => total + value, 0)),
        maxMs: round(longTaskDurations.length ? Math.max(...longTaskDurations) : 0),
      },
      nodes: document.getElementsByTagName('*').length,
    };
}

export function assertBenchmarkScale(report, scale, options = {}) {
  const closeTo = (actual, expected, tolerance = 0) => {
    const numeric = parseFloat(String(actual).replace(/_/g, ''));
    if (Math.abs(numeric - expected) > tolerance) {
      throw new Error(`Expected extent ${String(expected)}, received ${actual}`);
    }
  };
  const bounded = (name, count, limit) => {
    if (!(count > 0 && count < limit)) {
      throw new Error(`${name} mounted ${String(count)} nodes; expected 1-${String(limit - 1)}`);
    }
  };
  bounded('Channel List', report.channelList.rendered, 60);
  if (report.recentlyWatched.rendered !== 50) {
    throw new Error(
      `Recently Watched mounted ${String(report.recentlyWatched.rendered)} rows; expected 50`,
    );
  }
  bounded('Sidebar', report.sidebar.rendered, 60);
  if (report.sidebar.logoReveal.initialSpacers < 2
      || report.sidebar.logoReveal.initialImages !== 0
      || report.sidebar.logoReveal.invalidImages !== 0
      || report.sidebar.logoReveal.revealed < 2
      || report.sidebar.logoReveal.maxPerFrame > 1) {
    throw new Error(
      `Sidebar logo reveal did not remain blank and frame-paced: ${JSON.stringify(
        report.sidebar.logoReveal,
      )}`,
    );
  }
  bounded('EPG channels', report.epg.renderedChannels, 50);
  bounded('EPG programs', report.epg.renderedPrograms, 40);
  bounded('Movies', report.movies.rendered, 60);
  bounded('Series', report.series.rendered, 60);
  bounded('Episodes', report.series.episodes.rendered, 20);
  bounded('Search programs', report.search.xtream.renderedPrograms, 30);
  assertSearchIndexSamples('Xtream', report.search.xtream, options.tvQuirks);
  if (!report.interactions.wheelToDpad.focusedConnected) {
    throw new Error('Wheel-to-D-pad focus is detached');
  }
  if (!report.interactions.epgChannelTransition.selected
      || report.interactions.epgChannelTransition.renderedPrograms < 1) {
    throw new Error('EPG channel transition did not render its schedule');
  }
  if (report.interactions.epgDateTitles.length !== 3
      || new Set(report.interactions.epgDateTitles).size !== 3) {
    throw new Error('EPG date transition coverage is incomplete');
  }
  const sparse = report.interactions.sparseSearch;
  if (sparse.channels !== 1 || sparse.movies !== 1 || sparse.programs !== 1) {
    throw new Error('Sparse search did not retain exactly one result per collection');
  }
  const expectedGroupCounts = {
    'builtin:all': scale,
    'source:Group 1': Math.ceil((scale - 1) / 100),
    'source:Small Group': 1,
  };
  if (report.interactions.groupSwitching.states.length !== 9
      || report.interactions.groupSwitching.states.some((state) =>
        state.rendered < 1 || state.channels !== expectedGroupCounts[state.group])) {
    throw new Error('Repeated group switching rendered an incorrect collection');
  }
  if (!report.stress.documentAlive) {
    throw new Error('App document terminated during the benchmark');
  }
  if (report.stress.heartbeats < 1) {
    throw new Error('Event-loop watchdog did not run');
  }
  if (report.stress.maxEventLoopGapMs >= report.stress.freezeThresholdMs) {
    throw new Error(
      `Event loop froze for ${String(report.stress.maxEventLoopGapMs)}ms`,
    );
  }
  if (report.parsers.m3u.channels !== scale
      || report.parsers.derivedIndexes.channels !== scale
      || report.parsers.xmltv.programmes !== scale) {
    throw new Error('Raw parser benchmark did not produce the requested scale');
  }
  closeTo(report.channelList.totalSize, scale * 88);
  if (!report.recentlyWatched.liveRendered || !report.recentlyWatched.catchupRendered) {
    throw new Error('Recently Watched did not render both mixed-height row types');
  }
  closeTo(report.sidebar.totalSize, scale * 88);
  closeTo(report.epg.channelTotalSize, scale * 72);
  closeTo(report.epg.programTotalSize, scale * 80, 2048);
  // All Categories lists every category in the grid sidebar, empty ones
  // included: a 60px row plus its 6px gap each.
  closeTo(report.movies.categoryTotalSize, scale * 66, 66);
  // Beside the sidebar the grid fits six columns of 395px rows.
  closeTo(report.movies.totalSize, Math.ceil(scale / 6) * 395, 32);
  closeTo(report.series.totalSize, Math.ceil(scale / 6) * 395, 32);
  closeTo(report.series.episodes.totalSize, scale * 138);
  closeTo(report.search.programTotalSize, scale * 109);
}

export function assertColdLoadBenchmark(report, scale) {
  if (report.channels !== scale) {
    throw new Error(
      `Cold load rendered ${String(report.channels)} channels; expected ${String(scale)}`,
    );
  }
  if (!(report.rendered > 0 && report.rendered < 60)) {
    throw new Error(
      `Cold load mounted ${String(report.rendered)} channel rows; expected 1-59`,
    );
  }
  if (!(report.readyMs > 0)) throw new Error('Cold load timing was not recorded');
}
