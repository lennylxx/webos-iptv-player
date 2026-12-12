import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import {
  bytesToMiB,
  formatUrlHost,
  resolveLocalAddress,
  roundHundredths,
  writeBenchmarkResponse,
} from './benchmark-shared.mjs';
import { errorMessage } from './app-teardown.mjs';

// Streams a synthetic Xtream playlist of up to hundreds of thousands of
// entries and samples renderer RSS and page heap while the app loads it.

export const LARGE_PLAYLIST_CATEGORIES = 605;
const LARGE_PLAYLIST_KEPT_CATEGORIES = 30;

// Keeps about 5% of the large playlist's Live categories, as a user trimming
// a provider catalog down to a few countries would.
export function largePlaylistCategoryFilter() {
  return {
    mode: 'include',
    ids: Array.from({ length: LARGE_PLAYLIST_KEPT_CATEGORIES }, (_, index) => String(index)),
  };
}

export function largePlaylistFilteredChannels(liveEntries, filter) {
  const kept = new Set(filter.ids.map(Number));
  let channels = 0;
  for (let index = 0; index < liveEntries; index++) {
    if (kept.has(index % LARGE_PLAYLIST_CATEGORIES)) channels++;
  }
  return channels;
}

export async function measureLargePlaylistMemory(options, io) {
  if (options.liveEntries > options.totalEntries) {
    throw new Error('Large playlist Live count cannot exceed total entries');
  }
  const server = await startLargePlaylistBenchmarkServer(options);
  try {
    await io.page.goto('/');
    await io.page.evaluate(installLargePlaylistSource, {
      id: 'benchmark-control',
      name: 'Control',
      url: `${server.origin}/tiny.m3u`,
      source: 'url',
    });
    await io.page.reload({ waitUntil: 'domcontentloaded' });
    await io.page.evaluate(waitForLargePlaylistChannelCount, {
      expected: 1,
      timeoutMs: options.timeoutMs,
    });
    await io.delay(1500);
    await io.collectGarbage();
    const baseline = await sampleChromiumMemory(io);

    await io.page.evaluate(installLargePlaylistSource, {
      id: options.accountId,
      name: 'Large Playlist',
      url: server.origin,
      source: 'xtream',
      xtream: {
        username: 'u',
        password: 'p',
        liveOutput: 'ts',
        ...(options.liveCategories ? { liveCategories: options.liveCategories } : {}),
      },
    });

    const samples = [baseline];
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        await io.delay(options.sampleIntervalMs);
        const sample = await sampleChromiumMemory(io).catch(() => null);
        if (sample) samples.push(sample);
      }
    })();
    let readyMs;
    try {
      const started = performance.now();
      await io.page.reload({ waitUntil: 'domcontentloaded' });
      await io.page.evaluate(waitForLargePlaylistChannelCount, {
        expected: options.expectedChannels ?? options.liveEntries,
        timeoutMs: options.timeoutMs,
      });
      readyMs = performance.now() - started;
      await io.delay(1500);
      await io.collectGarbage();
      samples.push(await sampleChromiumMemory(io));
    } finally {
      sampling = false;
      await sampler;
    }

    const retained = samples[samples.length - 1];
    const peakRssBytes = Math.max(...samples.map(sample => sample.rssBytes));
    const peakHeapBytes = Math.max(...samples.map(sample => sample.heapUsedBytes));
    return {
      totalEntries: options.totalEntries,
      liveEntries: options.liveEntries,
      keptCategories: options.liveCategories?.ids.length ?? LARGE_PLAYLIST_CATEGORIES,
      playlistBytes: options.playlistBytes,
      playlistMiB: bytesToMiB(options.playlistBytes),
      catalogBytes: server.stats.catalogBytes,
      catalogMiB: bytesToMiB(server.stats.catalogBytes),
      chunkBytes: options.chunkBytes,
      chunkDelayMs: options.chunkDelayMs,
      playlistDurationMs: roundHundredths(server.stats.playlistDurationMs),
      readyMs: roundHundredths(readyMs),
      channels: await io.page.evaluate(readLargePlaylistChannelCount),
      samples: samples.length,
      baselineRendererProcesses: baseline.rendererCount,
      peakRendererProcesses: Math.max(...samples.map(sample => sample.rendererCount)),
      baselineRssMiB: bytesToMiB(baseline.rssBytes),
      peakRssMiB: bytesToMiB(peakRssBytes),
      peakRssDeltaMiB: bytesToMiB(peakRssBytes - baseline.rssBytes),
      retainedRssMiB: bytesToMiB(retained.rssBytes),
      retainedRssDeltaMiB: bytesToMiB(retained.rssBytes - baseline.rssBytes),
      baselineHeapMiB: bytesToMiB(baseline.heapUsedBytes),
      peakHeapMiB: bytesToMiB(peakHeapBytes),
      peakHeapDeltaMiB: bytesToMiB(peakHeapBytes - baseline.heapUsedBytes),
      retainedHeapMiB: bytesToMiB(retained.heapUsedBytes),
      retainedHeapDeltaMiB: bytesToMiB(retained.heapUsedBytes - baseline.heapUsedBytes),
    };
  } finally {
    await server.close();
  }
}

export const LARGE_PLAYLIST_REFRESH_ACCOUNT_ID = 'benchmark-large-playlist-refresh';
// The playlist refreshes on the app's default six hours; the guide's own
// timer is set far past it, so firing the timers due by then runs only the
// playlist refresh, and the refresher's re-arm at exactly this interval
// marks the refresh, its guide tail and views included, as done.
const REFRESH_INTERVAL_HOURS = 6;
const GUIDE_REFRESH_INTERVAL_HOURS = 24;
const REFRESH_INTERVAL_MS = REFRESH_INTERVAL_HOURS * 3_600_000;
// The cache write a refresh ends with lets the Search prewarm build once the
// page is idle, which logs nothing when it has nothing to build.
export const REFRESH_SETTLE_MS = 3000;
const REFRESH_POLL_MS = 250;
// How long the page may take to answer a channel-count wait beyond its own
// timeout.
const PAGE_ANSWER_MARGIN_MS = 30_000;

// The record the app keeps of an Xtream account's Live categories, which
// the TV fixture backs up for each benchmark account.
export function liveCategorySnapshotKey(accountId) {
  return `live-categories:${accountId}`;
}

// Growth counts from the first refresh on, so two rounds is the least that
// measures it.
export function assertRefreshRounds(rounds) {
  if (!Number.isInteger(rounds) || rounds < 2) {
    throw new Error('BENCHMARK_LARGE_PLAYLIST_REFRESH_ROUNDS must be an integer of at least 2');
  }
  return rounds;
}

export function largePlaylistRefreshRounds() {
  return assertRefreshRounds(Number(process.env.BENCHMARK_LARGE_PLAYLIST_REFRESH_ROUNDS ?? '4'));
}

// Loads the large playlist once, then fires the app's own automatic refresh
// round after round through the timer shim below and samples memory after
// each one, so a refresh that keeps the list it replaced shows as heap
// growth. The desktop and the TV each supply `io` (see
// LargePlaylistRefreshIo); `samplePeak` runs while a refresh is in flight,
// so it must be cheap.
export async function runLargePlaylistRefreshBenchmark(options, io) {
  assertRefreshRounds(options.refreshRounds);
  const expected = options.expectedChannels ?? options.liveEntries;
  const server = await startLargePlaylistBenchmarkServer(options);
  let removePreload = null;
  let stopProcessSampling = null;
  let failure = null;
  try {
    removePreload = await io.addPreloadScript(refreshTimerShimSource());
    await io.evaluate(installLargePlaylistSource, {
      id: options.accountId,
      name: 'Large Playlist',
      url: server.origin,
      source: 'xtream',
      xtream: { username: 'u', password: 'p', liveOutput: 'ts' },
    });
    await io.evaluate(installRefreshIntervals, {
      playlistHours: REFRESH_INTERVAL_HOURS,
      guideHours: GUIDE_REFRESH_INTERVAL_HOURS,
    });
    await io.reload();
    await io.evaluate(waitForLargePlaylistChannelCount, {
      expected,
      timeoutMs: options.timeoutMs,
    }, options.timeoutMs + PAGE_ANSWER_MARGIN_MS);
    await waitForRefreshProgress(io, options, { from: 0, channels: expected, round: 0, intervalMs: null });
    await io.delay(REFRESH_SETTLE_MS);
    await io.collectGarbage();
    const loaded = await io.sampleMemory();

    if (io.startProcessSampling) stopProcessSampling = await io.startProcessSampling();
    let peakHeapBytes = loaded.heapUsedBytes;
    let peakRssBytes = loaded.rssBytes;
    const notePeak = (sample) => {
      peakHeapBytes = Math.max(peakHeapBytes, sample.heapUsedBytes);
      if (sample.rssBytes !== null) peakRssBytes = Math.max(peakRssBytes ?? 0, sample.rssBytes);
    };
    const rounds = [];
    for (let round = 1; round <= options.refreshRounds; round++) {
      const from = (await io.evaluate(readRefreshEvents)).events.length;
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          await io.delay(options.sampleIntervalMs);
          const sample = await io.samplePeak().catch(() => null);
          if (sample) notePeak(sample);
        }
      })();
      try {
        if (!await io.evaluate(fireRefreshTimers, REFRESH_INTERVAL_MS)) {
          throw new Error(`Automatic refresh ${String(round)} had no timer to fire`);
        }
        await waitForRefreshProgress(io, options, {
          from,
          channels: expected,
          round,
          intervalMs: REFRESH_INTERVAL_MS,
        });
        await io.delay(REFRESH_SETTLE_MS);
      } finally {
        sampling = false;
        await sampler;
      }
      await io.collectGarbage();
      const sample = await io.sampleMemory();
      notePeak(sample);
      rounds.push(sample);
    }
    if (!stopProcessSampling) {
      return summarizeRefreshRounds(options, loaded, rounds, peakHeapBytes, peakRssBytes);
    }
    const processMemory = await stopProcessSampling();
    stopProcessSampling = null;
    if (processMemory) notePeak({ heapUsedBytes: 0, rssBytes: processMemory.peakRssMiB * 1_048_576 });
    return {
      ...summarizeRefreshRounds(options, loaded, rounds, peakHeapBytes, peakRssBytes),
      rendererHighWaterMiB: processMemory?.rendererHighWaterMiB ?? null,
    };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      if (stopProcessSampling) await stopProcessSampling().catch(() => null);
      // A failed removal goes with the run's own error rather than replacing it.
      if (removePreload) {
        await removePreload().catch((error) => {
          if (!failure) throw error;
          failure.message += ` (removing the timer shim also failed: ${errorMessage(error)})`;
        });
      }
    } finally {
      await server.close();
    }
  }
}

async function waitForRefreshProgress(io, options, target) {
  const started = Date.now();
  for (;;) {
    const progress = refreshProgress(await io.evaluate(readRefreshEvents), target);
    if (progress.loaded && progress.rearmed && progress.cached) return;
    if (Date.now() - started > options.timeoutMs) {
      const what = target.round ? `Automatic refresh ${String(target.round)}` : 'The first load';
      throw new Error(`${what} did not finish: ${JSON.stringify(progress)}`);
    }
    await io.delay(REFRESH_POLL_MS);
  }
}

// How far the load logged after event `from` has come: its whole network
// load, the refresher's re-arm at `intervalMs` after it (null skips that),
// and its playlist cache write. A failed load or cache write throws.
export function refreshProgress({ events, arms }, { from, channels, round, intervalMs }) {
  const progress = { loaded: false, rearmed: intervalMs === null, cached: false };
  for (let index = from; index < events.length; index++) {
    const event = events[index];
    if (/event=playlist\.cache\.write\.(skipped|failed|cancelled)(\s|$)/.test(event)) {
      const what = round ? `refresh ${String(round)}` : 'the first load';
      throw new Error(`The playlist cache write after ${what} did not complete: ${event}`);
    }
    if (!progress.loaded) {
      if (!hasField(event, 'event=playlist.load.completed')) continue;
      assertRefreshCompleted(event, channels, round);
      progress.loaded = true;
      if (!progress.rearmed) {
        progress.rearmed = arms.some(arm => arm.delay === intervalMs && arm.events > index);
      }
    } else if (hasField(event, 'event=playlist.cache.write.completed')) {
      progress.cached = true;
    }
  }
  return progress;
}

function hasField(event, field) {
  return event.split(/\s+/).indexOf(field) >= 0;
}

// The desktop side of runLargePlaylistRefreshBenchmark, on a page that has
// not loaded the app yet.
export async function measureLargePlaylistRefreshMemory(options, io) {
  await io.page.goto('/');
  return runLargePlaylistRefreshBenchmark(options, {
    evaluate: (fn, arg) => io.page.evaluate(fn, arg),
    delay: io.delay,
    // The page's context closes with the run, taking the script with it.
    addPreloadScript: async (source) => {
      await io.page.addInitScript(source);
      return async () => {};
    },
    reload: () => io.page.reload({ waitUntil: 'domcontentloaded' }),
    collectGarbage: io.collectGarbage,
    sampleMemory: () => sampleChromiumMemory(io),
    samplePeak: () => sampleChromiumMemory(io),
  });
}

// `heapGrowthMiB` counts from the first refresh on, past the state it builds
// lazily, so it shows a refresh that keeps one more list every round;
// `firstRefreshHeapDeltaMiB`, from the loaded state, shows one that keeps a
// single stale list, which leaves the rounds after it flat. A TV sample
// without an RSS reading leaves the RSS fields null.
export function summarizeRefreshRounds(options, loaded, rounds, peakHeapBytes, peakRssBytes) {
  if (rounds.length < 2) throw new Error('The refresh benchmark needs at least two rounds');
  const first = rounds[0];
  const last = rounds[rounds.length - 1];
  const rss = bytes => (bytes === null ? null : bytesToMiB(bytes));
  return {
    totalEntries: options.totalEntries,
    liveEntries: options.liveEntries,
    playlistBytes: options.playlistBytes,
    rounds: rounds.length,
    loadedHeapMiB: bytesToMiB(loaded.heapUsedBytes),
    loadedRssMiB: rss(loaded.rssBytes),
    roundHeapMiB: rounds.map(round => bytesToMiB(round.heapUsedBytes)),
    roundRssMiB: rounds.map(round => rss(round.rssBytes)),
    firstRefreshHeapDeltaMiB: bytesToMiB(first.heapUsedBytes - loaded.heapUsedBytes),
    heapGrowthMiB: bytesToMiB(last.heapUsedBytes - first.heapUsedBytes),
    rssGrowthMiB: first.rssBytes === null || last.rssBytes === null
      ? null
      : bytesToMiB(last.rssBytes - first.rssBytes),
    peakHeapMiB: bytesToMiB(peakHeapBytes),
    peakRssMiB: rss(peakRssBytes),
  };
}

export function installRefreshIntervals({ playlistHours, guideHours }) {
  localStorage.setItem('iptv_playlist_refresh_interval_hours', JSON.stringify(playlistHours));
  localStorage.setItem('iptv_epg_refresh_interval_hours', JSON.stringify(guideHours));
  // The refresh is followed through its info-level log events.
  localStorage.removeItem('iptv_log_level');
}

// Injected before the app loads, this keeps every timer of an hour or more
// so the runner can fire the ones due by a given delay at once, which runs
// the app's automatic refresh as if its six hours had passed. It records
// each playlist.* log event, and each long timer armed with the number of
// events logged before it. Kept ES5.
export function refreshTimerShimSource() {
  return `(${installRefreshTimerShim.toString()})();`;
}

function installRefreshTimerShim() {
  if (window.__benchmarkRefreshTimers) return;
  var realSetTimeout = window.setTimeout;
  var realClearTimeout = window.clearTimeout;
  var long = {};
  var state = { events: [], arms: [] };
  window.__benchmarkRefreshTimers = state;
  window.setTimeout = function (callback, delay) {
    var args = Array.prototype.slice.call(arguments, 2);
    if (typeof callback !== 'function' || !(Number(delay) >= 3600000)) {
      return realSetTimeout.apply(window, arguments);
    }
    var id = realSetTimeout.call(window, function () {
      delete long[id];
      callback.apply(window, args);
    }, delay);
    long[id] = { callback: callback, args: args, delay: Number(delay) };
    state.arms.push({ delay: Number(delay), events: state.events.length });
    return id;
  };
  window.clearTimeout = function (id) {
    delete long[id];
    return realClearTimeout.call(window, id);
  };
  state.fire = function (maxDelay) {
    var ids = Object.keys(long).filter(function (id) { return long[id].delay <= maxDelay; });
    ids.forEach(function (id) {
      var timer = long[id];
      delete long[id];
      realClearTimeout.call(window, Number(id));
      realSetTimeout.call(window, function () { timer.callback.apply(window, timer.args); }, 0);
    });
    return ids.length;
  };
  ['log', 'warn', 'error'].forEach(function (level) {
    var real = console[level];
    console[level] = function () {
      var text = Array.prototype.join.call(arguments, ' ');
      if (text.indexOf('event=playlist.') >= 0) state.events.push(text);
      return real.apply(console, arguments);
    };
  });
}

export function fireRefreshTimers(maxDelayMs) {
  return window.__benchmarkRefreshTimers.fire(maxDelayMs);
}

export function readRefreshEvents() {
  const state = window.__benchmarkRefreshTimers;
  return { events: state.events.slice(), arms: state.arms.slice() };
}

// Throws unless the load event is a whole network load.
export function assertRefreshCompleted(event, channels, round) {
  const fields = new Set(event.split(/\s+/));
  if (!fields.has('source=network') || !fields.has('failed=0')
      || !fields.has(`channels=${String(channels)}`)) {
    const what = round ? `Automatic refresh ${String(round)}` : 'The first load';
    throw new Error(`${what} failed: ${event}`);
  }
}

export async function startLargePlaylistBenchmarkServer(options) {
  const publicHost = options.advertisedHost ?? (
    options.deviceIp ? await resolveLocalAddress(options.deviceIp) : '127.0.0.1'
  );
  const bindHost = options.deviceIp ? '0.0.0.0' : '127.0.0.1';
  const stats = {
    catalogBytes: 0,
    playlistDurationMs: 0,
  };
  let origin = '';
  // Closing ends the responses still streaming and their paced chunk
  // delays, so a failed phase does not wait out a whole playlist.
  let closed = false;
  const sockets = new Set();
  const pauses = new Set();
  const control = {
    closed: () => closed,
    pause: milliseconds => new Promise((resolve) => {
      if (closed) {
        resolve();
        return;
      }
      const pause = {
        resolve,
        timer: setTimeout(() => {
          pauses.delete(pause);
          resolve();
        }, milliseconds),
      };
      pauses.add(pause);
    }),
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url || '/', 'http://host');
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Cache-Control', 'no-store');
    if (url.pathname === '/tiny.m3u') {
      response.writeHead(200, { 'Content-Type': 'application/x-mpegURL' });
      response.end('#EXTM3U\n#EXTINF:-1,Control\nhttp://host/control\n');
      return;
    }
    if (url.pathname === '/xmltv.php') {
      response.writeHead(200, { 'Content-Type': 'application/xml' });
      response.end('<?xml version="1.0"?><tv></tv>');
      return;
    }
    if (url.pathname === '/player_api.php') {
      const action = url.searchParams.get('action');
      if (action === 'get_live_streams') {
        void streamLargeLiveCatalog(response, options, stats, control);
        return;
      }
      if (action === 'get_live_categories') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(Array.from({ length: LARGE_PLAYLIST_CATEGORIES }, (_, index) => ({
          category_id: String(index),
          category_name: `Group ${String(index).padStart(3, '0')}`,
        }))));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        user_info: {
          auth: 1,
          status: 'Active',
          max_connections: 1,
          allowed_output_formats: ['m3u8', 'ts'],
        },
        server_info: { timezone: 'UTC' },
      }));
      return;
    }
    if (url.pathname === '/get.php') {
      void streamLargePlaylist(response, origin, options, stats, control);
      return;
    }
    response.writeHead(404).end('Not found');
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(options.port ?? 0, bindHost);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Large playlist server did not bind to a TCP port');
  }
  origin = `http://${formatUrlHost(publicHost)}:${String(address.port)}`;
  return {
    origin,
    stats,
    close: async () => {
      closed = true;
      for (const pause of pauses) {
        clearTimeout(pause.timer);
        pause.resolve();
      }
      pauses.clear();
      const done = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await done;
    },
  };
}

async function streamLargeLiveCatalog(response, options, stats, control) {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  let batch = '[';
  let total = 0;
  for (let index = 0; index < options.liveEntries; index++) {
    batch += `${index ? ',' : ''}{"stream_id":"${largePlaylistEntryId(index)}",`
      + `"category_id":"${String(index % LARGE_PLAYLIST_CATEGORIES)}"}`;
    if (batch.length >= options.chunkBytes) {
      total += Buffer.byteLength(batch);
      if (control.closed() || !await writeBenchmarkResponse(response, batch)) return;
      batch = '';
    }
  }
  batch += ']';
  total += Buffer.byteLength(batch);
  if (!await writeBenchmarkResponse(response, batch)) return;
  stats.catalogBytes = total;
  response.end();
}

async function streamLargePlaylist(response, origin, options, stats, control) {
  const started = performance.now();
  const header = '#EXTM3U\n';
  const payloadBytes = options.playlistBytes - Buffer.byteLength(header);
  const recordBytes = Math.floor(payloadBytes / options.totalEntries);
  const largerRecords = payloadBytes % options.totalEntries;
  response.writeHead(200, {
    'Content-Length': String(options.playlistBytes),
    'Content-Type': 'application/octet-stream',
  });
  if (!await writeBenchmarkResponse(response, header)) return;
  let batch = '';
  for (let index = 0; index < options.totalEntries; index++) {
    const targetBytes = recordBytes + (index < largerRecords ? 1 : 0);
    batch += buildLargePlaylistRecord(index, targetBytes, origin, options.liveEntries);
    if (batch.length >= options.chunkBytes) {
      if (control.closed() || !await writeBenchmarkResponse(response, batch)) return;
      batch = '';
      if (options.chunkDelayMs > 0) await control.pause(options.chunkDelayMs);
    }
  }
  if (batch && !await writeBenchmarkResponse(response, batch)) return;
  stats.playlistDurationMs = performance.now() - started;
  response.end();
}

function buildLargePlaylistRecord(index, targetBytes, origin, liveEntries) {
  const id = largePlaylistEntryId(index < liveEntries
    ? index
    : (index - liveEntries) % liveEntries);
  const group = String(index % LARGE_PLAYLIST_CATEGORIES).padStart(3, '0');
  const kind = index < liveEntries
    ? 'live'
    : ['movie', 'series', 'vod'][index % 3];
  const extension = kind === 'live' ? 'ts' : kind === 'series' ? 'mkv' : 'mp4';
  const base = [
    `#EXTINF:-1 tvg-id="ch${id}" tvg-name="Channel ${id}" `
      + `group-title="Group ${group}" catchup="xc" catchup-days="7" `
      + `custom="v${id}",Channel ${id}\n`,
    '#EXTVLCOPT:http-user-agent=BenchmarkAgent\n',
    `${origin}/${kind}/u/p/${id}.${extension}\n`,
  ].join('');
  const paddingBytes = targetBytes - Buffer.byteLength(base);
  if (paddingBytes < 2) {
    throw new Error(
      `Large playlist record ${String(index)} needs ${String(Buffer.byteLength(base))} bytes, `
      + `but its target is ${String(targetBytes)}`,
    );
  }
  return `${base}#${'x'.repeat(paddingBytes - 2)}\n`;
}

function largePlaylistEntryId(index) {
  return String(index + 1).padStart(6, '0');
}

export function installLargePlaylistSource(playlist) {
  localStorage.setItem('iptv_playlists', JSON.stringify([playlist]));
  localStorage.removeItem('iptv_selectedXtream');
  localStorage.removeItem('iptv_cached_playlist');
}

export async function waitForLargePlaylistChannelCount(options) {
  const started = Date.now();
  while (Date.now() - started < options.timeoutMs) {
    const spacer = document.querySelector('.channel-list-spacer');
    const height = Number.parseFloat(spacer?.style.height || '0');
    // A newer app reaches the count before its load ends; an older one has no progress bar.
    if (Math.round(height / 88) === options.expected
        && !document.querySelector('.tab-bar-progress.active')) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${String(options.expected)} channels`);
}

export function readLargePlaylistChannelCount() {
  const spacer = document.querySelector('.channel-list-spacer');
  return Math.round(Number.parseFloat(spacer?.style.height || '0') / 88);
}

async function sampleChromiumMemory(io) {
  const [processes, heap] = await Promise.all([
    io.browserCdp.send('SystemInfo.getProcessInfo'),
    io.pageCdp.send('Runtime.getHeapUsage'),
  ]);
  const pids = processes.processInfo
    .filter(info => info.type.toLowerCase() === 'renderer')
    .map(info => info.id)
    .filter(pid => Number.isInteger(pid) && pid > 0);
  return {
    rssBytes: await processRss(pids),
    heapUsedBytes: heap.usedSize,
    rendererCount: pids.length,
  };
}

async function processRss(pids) {
  if (!pids.length) return 0;
  const output = await new Promise((resolve, reject) => {
    execFile('ps', ['-o', 'rss=', '-p', pids.join(',')], {
      encoding: 'utf8',
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
  return output.trim().split(/\s+/)
    .filter(Boolean)
    .reduce((total, value) => total + Number(value) * 1024, 0);
}
