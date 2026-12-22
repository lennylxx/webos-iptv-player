import { pageProbe, pageTools } from '../probes/page-tools.ts';
import type { KeyDistribution, MixedScriptSearchFixture } from '../shared/types.ts';

type GuideHead = {
  timestamp: number;
  updatedAt?: number;
  data: { format: string; programmes: string[] };
};
type Programme = [number, number, string, string, string, string];
type SettledQuery = keyof MixedScriptSearchFixture['expected'];
type SearchSource = 'channels' | 'movies' | 'series' | 'programmes';
type SearchReply = {
  id: number;
  kind: string;
  error?: unknown;
  result: Record<SearchSource, { indices: number[] }> & { persist?: unknown[] };
};
type QueryTiming = {
  query: string;
  settled: boolean;
  posted: number;
  worker: ProbeWorker;
  answered: number;
  frame: number;
  data: SearchReply | null;
};
type SettledWorkers = { live: number; failures: string[] };
type ProbeWindow = Window & { __benchmarkSettledWorkers?: SettledWorkers };

interface ProbeWorker {
  postMessage(
    message: { task: string; id: number; payload?: Record<string, unknown> & { query: string } },
    options?: Transferable[] | StructuredSerializeOptions,
  ): void;
  addEventListener(
    type: string,
    listener: (this: ProbeWorker, event: MessageEvent<SearchReply>) => void,
    options?: boolean | AddEventListenerOptions,
  ): void;
}

export async function installUniqueGroupFixture({ scale, playlistKey }: { scale: number; playlistKey: string }) {
  const api = window.__IPTV_BENCHMARK__;
  if (!api) throw new Error('Missing playlist fixture helpers');
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const tx = db.transaction('playlist-cache', 'readwrite');
  const store = tx.objectStore('playlist-cache');
  const playlist = await api.readPlaylist(store, playlistKey);
  if (!playlist || playlist.channels.length !== scale) {
    db.close();
    throw new Error('Cannot install unique groups without the channel fixture');
  }
  const { head, channels } = playlist;
  for (let index = 0; index < channels.length; index++) {
    channels[index].group = `Group ${String(index)}`;
  }
  api.writePlaylist(store, { ...head, data: { ...head.data, channels } });
  await new Promise<void>((resolve, reject) => {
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

export async function installM3USearchFixture({ playlistKey }: { playlistKey: string }) {
  const api = window.__IPTV_BENCHMARK__;
  if (!api) throw new Error('Missing playlist fixture helpers');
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
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const tx = db.transaction('playlist-cache', 'readwrite');
  const store = tx.objectStore('playlist-cache');
  const playlistRecord = await api.readPlaylist(store, playlistKey);
  if (!playlistRecord) {
    db.close();
    throw new Error('M3U Search benchmark requires a cached playlist fixture');
  }
  playlistRecord.head.data.sourceSignature = sourceSignature;
  store.put(playlistRecord.head);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  return { playlists: 1 };
}

export const searchTools = pageProbe(pageTools, function searchTools(tools) {
  const { sleep, round, distribution, recordFrame } = tools;
  const waitForSearchQuery = async (query: string, timeout = 30_000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const view = document.querySelector<HTMLElement>('#view-search .search-view');
      if (view?.dataset.searchQuery === query
          && view.dataset.searchPending === 'false') return;
      await sleep(5);
    }
    throw new Error(`Timed out waiting for Search query '${query}'`);
  };
  // Waits until no stored Search index changes and the app worker has exited,
  // past the startup prewarm's idle deadline. `clear` then drops every stored
  // index, so the next open builds each one (cold); otherwise it loads them (warm).
  const settleSearchIndexes = async (clear: boolean, timeout = 120_000) => {
    const withStore = <T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>) => new Promise<T>((resolve, reject) => {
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
    const workers = (window as Window & { __benchmarkAppWorkers?: { live: number } }).__benchmarkAppWorkers;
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
  const measureSearchIndexBuild = async (open: () => void, timeout = 60_000) => {
    let ready = false;
    const cacheFallbacks: string[] = [];
    const originalLog = console.log;
    console.log = function (...args) {
      if (args.indexOf('event=search.worker.index.ready') !== -1) ready = true;
      if (args.indexOf('event=search.worker.cache.fallback') !== -1) {
        cacheFallbacks.push(args.filter((arg) => typeof arg === 'string' && arg.indexOf('=') > 0).join(' '));
      }
      return originalLog.apply(this, args);
    };
    const workerPrototype: ProbeWorker = Worker.prototype;
    const originalPost = workerPrototype.postMessage;
    let postMs = 0;
    let posts = 0;
    const postBySource: Record<string, number> = {};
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
        const payload: Record<string, unknown> = message.payload || {};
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
      return originalListen.call(this, type, function (this: ProbeWorker, event) {
        const result = event.data && event.data.result;
        if (counting && result && Array.isArray(result.persist)) built += result.persist.length;
        return listener.call(this, event);
      }, ...rest);
    };
    const longTasks: PerformanceEntry[] = [];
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
    const tick = (now: number) => {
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
        await sleep(5);
      }
      const readyMs = performance.now() - started;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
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
        longTaskCount: observer ? tasks.length : null,
        longTaskTotalMs: observer ? round(tasks.reduce((total, value) => total + value, 0)) : null,
        longTaskMaxMs: observer ? round(tasks.reduce((max, value) => Math.max(max, value), 0)) : null,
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
      else delete (workerPrototype as Partial<ProbeWorker>).addEventListener;
    }
  };
  const measureQuery = async (input: HTMLInputElement, query: string, samples: number) => {
    const values: number[] = [];
    for (let index = 0; index < samples; index++) {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await waitForSearchQuery('');
      input.value = query;
      const started = performance.now();
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await waitForSearchQuery(query);
      await recordFrame(values, started);
    }
    return distribution(values);
  };
  return { ...tools, waitForSearchQuery, measureQuery, settleSearchIndexes, measureSearchIndexBuild };
});

export const runM3USearchBenchmark = pageProbe(searchTools, async function runM3USearchBenchmark(
  { distribution, clickCenter, frame, waitFor, waitForSearchQuery, measureQuery,
    settleSearchIndexes, measureSearchIndexBuild },
  options: { querySamples: number },
) {
  if (document.querySelector('[data-section="movies"]')
      || document.querySelector('[data-section="series"]')) {
    throw new Error('M3U Search fixture unexpectedly exposes Xtream sections');
  }
  const icon = document.querySelector('[data-section="search"]');
  if (!icon) throw new Error('Missing M3U Search icon');
  const clickIcon = () => clickCenter(icon);
  await settleSearchIndexes(true);
  const indexBuild = await measureSearchIndexBuild(clickIcon);
  const initialOpenMs = indexBuild.openMs;
  clickIcon();
  const storedIndexes = await settleSearchIndexes(false);
  const indexBuildWarm = { ...await measureSearchIndexBuild(clickIcon), storedIndexes };
  const input = document.querySelector<HTMLInputElement>('.tab-bar-search-input')!;
  const openValues = [];
  for (let index = 0; index < options.querySamples; index++) {
    if (document.querySelector('.tab-bar-search')?.classList.contains('expanded')) {
      clickIcon();
      await frame();
    }
    const started = performance.now();
    clickIcon();
    openValues.push(performance.now() - started);
    await frame();
  }
  const queryDistribution = (query: string) => measureQuery(input, query, options.querySamples);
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
});

// The cold open must build every source index and the warm one load them all.
type IndexBuild = { workerStarted: boolean; built: number };

export function assertSearchIndexSamples(label: string, report: {
  indexBuild: IndexBuild;
  indexBuildWarm: IndexBuild & { storedIndexes: number };
}) {
  const cold = report.indexBuild;
  const warm = report.indexBuildWarm;
  if (!cold.workerStarted || !(cold.built > 0)) {
    throw new Error(`${label} cold Search open built ${String(cold.built)} indexes on a ${cold.workerStarted ? 'new' : 'running'} worker`);
  }
  if (!warm.workerStarted || warm.built !== 0 || !(warm.storedIndexes > 0)) {
    const message = `${label} warm Search open built ${String(warm.built)} of ${String(warm.storedIndexes)} stored indexes`;
    throw new Error(message);
  }
}

export function assertM3USearchBenchmark(sample: Record<string, unknown>) {
  const report = sample as Awaited<ReturnType<typeof runM3USearchBenchmark>>;
  assertSearchIndexSamples('M3U', report);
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
// `options.now` stands in for the clock.
export async function installMixedScriptSearchFixture(options: {
  epgUrl: string;
  playlistKey: string;
  epgFormat: string;
  now?: number;
}) {
  const { playlistKey, epgFormat } = options;
  const api = window.__IPTV_BENCHMARK__;
  if (!api) throw new Error('Missing playlist fixture helpers');
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const tx = db.transaction(['playlist-cache', 'epg-cache'], 'readwrite');
  const store = tx.objectStore('playlist-cache');
  const guideStore = tx.objectStore('epg-cache');
  const [playlist, guide] = await Promise.all([
    api.readPlaylist(store, playlistKey),
    new Promise<GuideHead>((resolve, reject) => {
      const request = guideStore.get(options.epgUrl);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    }),
  ]);
  const blocks = guide && guide.data && guide.data.format === epgFormat ? guide.data.programmes : null;
  if (!playlist || !blocks) {
    db.close();
    throw new Error('Cannot install mixed-script names without the channel and guide fixture');
  }
  const { head: cached, channels } = playlist;
  const expected: MixedScriptSearchFixture['expected'] = { shorka: [], football: [] };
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
  const needle: Programme = [now - hour, now + 2 * hour, 'SettledGuideNeedle', '', '', ''];
  let edited = false;
  let programmes = 0;
  for (let block = 0; block < blocks.length; block++) {
    const entries = JSON.parse(blocks[block]);
    for (let index = 1; index < entries.length; index += 2) {
      if (entries[index - 1] === 'ch1') {
        const list: Programme[] = [];
        for (let field = 0; field < entries[index].length; field += 6) list.push(entries[index].slice(field, field + 6));
        const clear = list.filter(([start, stop]) => stop <= needle[0] || start >= needle[1]);
        const moved = list.filter(([start, stop]) => !(stop <= needle[0] || start >= needle[1]));
        let next = clear.reduce((end, [, stop]) => Math.max(end, stop), needle[1]);
        for (const programme of moved) {
          const length = programme[1] - programme[0];
          clear.push(([next, next + length] as (number | string)[]).concat(programme.slice(2)) as Programme);
          next += length;
        }
        clear.push(needle);
        clear.sort((x, y) => x[0] - y[0]);
        entries[index] = ([] as (string | number)[]).concat(...clear);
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
  api.writePlaylist(store, { ...cached, data: { ...cached.data, channels } });
  guide.timestamp = timestamp;
  if (typeof guide.updatedAt === 'number') guide.updatedAt = timestamp;
  guideStore.put(guide);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  return { channels: channels.length, programmes, guideTitle: needle[2], expected };
}

// Runs before the app on each load: counts the app's live workers from
// its lifecycle logs and records each that failed.
export function installSettledWorkerProbe() {
  const workers: SettledWorkers = { live: 0, failures: [] };
  (window as ProbeWindow).__benchmarkSettledWorkers = workers;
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
export const runSettledSearchBenchmark = pageProbe(pageTools, async function runSettledSearchBenchmark(
  { distribution, sleep, clickCenter },
  options: MixedScriptSearchFixture & { querySamples: number; catalogs: boolean },
) {
  let failed: () => string | null = () => null;
  // A failure is checked before each look at the condition, so a worker that
  // failed while the condition came true still fails the wait.
  const waitUntil = async (done: () => boolean | null, what: string, timeout = 120_000) => {
    const started = Date.now();
    for (;;) {
      const failure = failed();
      if (failure) throw new Error(failure);
      if (done()) return;
      if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${what}`);
      await sleep(25);
    }
  };
  const waitForSearchQuery = (query: string) => waitUntil(() => {
    const view = document.querySelector<HTMLElement>('#view-search .search-view');
    return view?.dataset.searchQuery === query && view.dataset.searchPending === 'false';
  }, `Search query '${query}'`);

  const workers = (window as ProbeWindow).__benchmarkSettledWorkers;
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
  let indexReady: { channels: number; programmes: number } | null = null;
  const originalLog = console.log;
  console.log = function (...args) {
    if (args.indexOf('event=search.index.ready') !== -1) {
      const field = (name: string) => {
        const arg = args.find((value) => typeof value === 'string' && value.startsWith(`${name}=`));
        return arg ? Number(arg.slice(name.length + 1)) : -1;
      };
      indexReady = { channels: field('channels'), programmes: field('programmes') };
    }
    return originalLog.apply(this, args);
  };
  const workerPrototype: ProbeWorker = Worker.prototype;
  const originalPost = workerPrototype.postMessage;
  const ownListen = Object.prototype.hasOwnProperty.call(workerPrototype, 'addEventListener');
  const originalListen = workerPrototype.addEventListener;
  const requests = new WeakMap<ProbeWorker, Map<number, QueryTiming>>();
  const stamped = new WeakSet<ProbeWorker>();
  let active = true;
  const queries: QueryTiming[] = [];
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
      requests.get(this)!.set(message.id, entry);
      queries.push(entry);
    }
    return originalPost.call(this, message, ...rest);
  };
  workerPrototype.addEventListener = function (type, listener, ...rest) {
    if (type !== 'message' || typeof listener !== 'function') {
      return originalListen.call(this, type, listener, ...rest);
    }
    stamped.add(this);
    return originalListen.call(this, type, function (this: ProbeWorker, event) {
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
  const input = document.querySelector<HTMLInputElement>('.tab-bar-search-input')!;
  const type = (value: string) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const answer = async (query: string, settled: boolean) => {
    const from = queries.length;
    let entry: QueryTiming | null = null;
    await waitUntil(() => {
      entry = queries.slice(from).find((value) => value.query === query && value.settled === settled
        && value.frame) || null;
      return !!entry;
    }, `the ${settled ? 'settled ' : ''}Search answer for '${query}'`, 60_000);
    if (entry!.data!.kind !== 'success') {
      throw new Error(`Search query '${query}' failed: ${JSON.stringify(entry!.data!.error)}`);
    }
    const failure = failed();
    if (failure) throw new Error(failure);
    return entry!;
  };
  const run = async (query: string, settled: boolean) => {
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
    clickCenter(icon);
    await waitUntil(() => indexReady && indexReady.channels === options.channels, 'the Search index', 180_000);
    if (indexReady!.programmes !== options.programmes) {
      throw new Error(`Search indexed ${String(indexReady!.programmes)} programmes; the guide holds ${String(options.programmes)}`);
    }
    const probe = async (query: string, source: SearchSource, count: number) => {
      const entry = await run(query, false);
      const found = entry.data!.result[source].indices.length;
      if (found !== count) {
        throw new Error(`Search found ${String(found)} ${source} for '${query}'; expected ${String(count)}`);
      }
    };
    await probe('rareprogramneedle', 'programmes', 1);
    if (options.catalogs) {
      await probe('raremovieneedle', 'movies', 1);
      await probe(`series ${String(options.channels - 1)}`, 'series', 1);
    }
    const sample = async (query: SettledQuery) => {
      const entry = await run(query, true);
      const channels = entry.data!.result.channels.indices;
      const expected = options.expected[query];
      if (JSON.stringify(channels) !== JSON.stringify(expected)) {
        throw new Error(`Settled Search ranked channels ${JSON.stringify(channels)} for '${query}'; expected ${JSON.stringify(expected)}`);
      }
      return { answerMs: entry.answered - entry.posted, frameMs: entry.frame - entry.posted, channels };
    };
    const measure = async (query: SettledQuery) => {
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
      programmes: indexReady!.programmes,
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
    else delete (workerPrototype as Partial<ProbeWorker>).addEventListener;
    if (input) type('');
  }
});

export function assertSettledSearchBenchmark(label: string, report: Awaited<ReturnType<typeof runSettledSearchBenchmark>>, fixture: MixedScriptSearchFixture) {
  for (const query of ['shorka', 'football'] as const) {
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

type GroupBenchmark = Record<'channelList' | 'sidebar' | 'epg', {
  rendered: number;
  totalSize: string;
  navigation: KeyDistribution;
}>;

export const runGroupBenchmark = pageProbe(pageTools, async function runGroupBenchmark(
  { waitFor, key, measureKeys }, options: { keySamples: number }): Promise<GroupBenchmark> {
  const pixelSize = (selector: string) => {
    const element = document.querySelector<HTMLElement>(selector);
    if (!element) return '';
    const numeric = parseFloat(element.style.height);
    return `${String(Math.round(numeric)).replace(/\B(?=(\d{3})+(?!\d))/g, '_')}px`;
  };
  const firstGroup = document.querySelector('.group-item[data-group-position="0"]');
  if (!firstGroup) throw new Error('Channel List group window is empty');
  firstGroup.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  const channelList = {
    rendered: document.querySelectorAll('.group-list .group-item').length,
    totalSize: pixelSize('.group-list-spacer'),
    navigation: await measureKeys('ArrowDown', 40, options.keySamples),
  };

  document.querySelector('.channel-item')?.dispatchEvent(
    new CustomEvent('nav:hover', { bubbles: true }),
  );
  key('Enter', 13);
  await waitFor('#view-player:not(.hidden)');
  if (document.querySelector('#player-osd:not(.hidden) .osd-controls')) key('Backspace', 461);
  key('ArrowLeft', 37);
  await waitFor('#player-sidebar:not(.hidden)');
  key('ArrowLeft', 37);
  const sidebar = {
    rendered: document.querySelectorAll('.sidebar-group-item').length,
    totalSize: pixelSize('.sidebar-group-spacer'),
    navigation: await measureKeys('ArrowDown', 40, options.keySamples),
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
    navigation: await measureKeys('ArrowDown', 40, options.keySamples),
  };
  key('Backspace', 461);
  key('Backspace', 461);
  await waitFor('#view-channels:not(.hidden)');

  return { channelList, sidebar, epg };
});

export function assertGroupBenchmarkScale(report: GroupBenchmark, scale: number) {
  const closeTo = (actual: string, expected: number) => {
    const numeric = parseFloat(String(actual).replace(/_/g, ''));
    if (Math.abs(numeric - expected) > 32) {
      throw new Error(`Expected group extent ${String(expected)}, received ${actual}`);
    }
  };
  const bounded = (name: string, count: number) => {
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
