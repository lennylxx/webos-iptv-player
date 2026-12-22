import { type InteractiveFlow, type InteractiveDevice } from '../fixtures/interactive.ts';


export interface InteractiveProbeConfig {
  flow: InteractiveFlow;
  needle: string;
  watchTimeoutMs: number;
  keyIntervalMs: number;
  quietMs: number;
  quietMaxBusyMs: number;
  minSettleMs: number;
  settleTimeoutMs: number;
  /** Measure only when the app shows and answers its first key, then stop. */
  appOnly?: boolean;
  phase?: 'seed' | 'measure';
}

export interface InteractiveProbeRaw {
  done: boolean;
  error: string | null;
  flow: InteractiveFlow;
  phase: 'seed' | 'measure';
  seeded: boolean;
  seedCoverage?: string;
  keyLatencies: number[];
  marks: Record<string, number>;
  events: Record<string, { first: number; last: number; count: number }>;
  gaps: Array<[number, number]>;
  longTasks: Array<[number, number]>;
  longTaskSupported: boolean;
  /** Worker RPC requests as [task, startMs, endMs, ok]. */
  workerTasks: Array<[string, number, number, number]>;
  hits: Record<string, number> | null;
  programmes: number | null;
  indexedProgrammes?: number | null;
  dropped: number | null;
  idb: { reads: number; commits: number } | null;
  /** Null when the run ended away from the Live view. */
  channels: number | null;
  liveDelivery?: { blocks: number; compactRows: number; plainRows: number; exceptionRows: number; bufferBytes: number };
  /** Main-thread JS heap, added by the runner. */
  heap?: {
    peakMiB: number;
    retainedMiB: number;
    workerPeakMiB?: number;
    workerRetainedMiB?: number;
    totalPeakMiB?: number;
    totalRetainedMiB?: number;
  };
  /** Worker busy CPU samples as [startMs, durationMs], added by the runner. */
  workerBusy?: Array<[number, number]>;
  workerCpu?: { cpuMs: number; pausedMs: number; rate: number; throttled: boolean };
}

type PendingTask = [task: string, start: number];
type ProbeState = Pick<InteractiveProbeRaw, 'flow' | 'phase' | 'keyLatencies' | 'marks' | 'events'
  | 'gaps' | 'longTasks' | 'longTaskSupported' | 'workerTasks' | 'done' | 'error'>
  & Partial<Pick<InteractiveProbeRaw, 'seeded' | 'seedCoverage' | 'programmes' | 'indexedProgrammes' | 'dropped' | 'hits'>>
  & { pendingTasks: Set<PendingTask>; workers: number; loadedChannels: number | null; result: null;
      liveDelivery?: InteractiveProbeRaw['liveDelivery'] };

declare global {
  interface Window {
    __interactiveProbe?: ProbeState;
    __idbLatency?: InteractiveProbeRaw['idb'];
  }
}

// Runs before the app's own scripts. The rAF loop below records every frame
// gap and resolves watchers one frame after their condition holds, i.e. once
// the frame showing it has been produced. Each flow then chains its probe
// actions in-page, so no runner round trip sits inside a measurement.
export function installInteractiveProbe(config: InteractiveProbeConfig) {
  if (window.top !== window) return;
  // The runner parks on the blank seed page between a Warm flow's launches.
  if (location.pathname.endsWith('/benchmark-seed.html')) return;
  const now = () => performance.now();
  const baseFlow = config.flow.endsWith('Warm') ? config.flow.slice(0, -4) : config.flow;
  // A TV reuses the same tab across rounds, so its runner supplies the phase.
  let phase = config.phase;
  if (!phase) {
    const launch = Number(sessionStorage.getItem('__interactiveLaunch') || '0') + 1;
    sessionStorage.setItem('__interactiveLaunch', String(launch));
    phase = baseFlow !== config.flow && launch === 1 ? 'seed' : 'measure';
  }
  const probe: ProbeState = {
    flow: config.flow,
    phase,
    keyLatencies: [],
    marks: {},
    events: {},
    gaps: [],
    longTasks: [],
    longTaskSupported: false,
    workerTasks: [],
    pendingTasks: new Set(),
    workers: 0,
    loadedChannels: null,
    done: false,
    error: null,
    result: null,
  };
  window.__interactiveProbe = probe;

  type Source = { store: string; key: string; timestamp?: number };
  let prewarmSources: Source[] = [];
  let workerIdled = false;
  let playlistWritten = false;
  const recordEvents = (args: unknown[]) => {
    for (const arg of args) {
      if (typeof arg !== 'string' || arg.indexOf('event=') !== 0) continue;
      const name = arg.slice(6);
      const entry = probe.events[name] || (probe.events[name] = { first: now(), last: 0, count: 0 });
      entry.count++;
      entry.last = now();
      if (name.startsWith('playlist.cache.write.')) playlistWritten = name === 'playlist.cache.write.completed';
      if (name === 'playlist.load.completed') {
        const field = args.find((value): value is string => typeof value === 'string' && value.indexOf('channels=') === 0);
        if (field) probe.loadedChannels = Number(field.slice(9));
      }
      if (name === 'epg.xmltv.load.completed') {
        for (const arg of args) {
          if (typeof arg === 'string' && arg.startsWith('programmes=')) probe.programmes = Number(arg.slice(11));
          if (typeof arg === 'string' && arg.startsWith('dropped=')) probe.dropped = Number(arg.slice(8));
        }
      }
      if (name === 'worker.lifecycle.created') probe.workers++;
      if (name === 'search.worker.index.ready' && args.includes('scope=unified')) {
        const count = args.find((value): value is string => typeof value === 'string' && value.startsWith('programmes='));
        probe.indexedProgrammes = Number(count?.slice(11));
      }
      if (name === 'worker.lifecycle.terminated' || name === 'worker.lifecycle.failed') {
        probe.workers = Math.max(0, probe.workers - 1);
        workerIdled = name === 'worker.lifecycle.terminated' && args.includes('reason=idle');
      }
    }
  };
  for (const level of ['log', 'warn', 'error'] as const) {
    const original = console[level];
    console[level] = function (...args: unknown[]) {
      recordEvents(args);
      return original.apply(this, args);
    };
  }
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) probe.longTasks.push([entry.startTime, entry.duration]);
    }).observe({ entryTypes: ['longtask'] });
    probe.longTaskSupported = !PerformanceObserver.supportedEntryTypes
      || PerformanceObserver.supportedEntryTypes.includes('longtask');
  } catch { /* Chromium 53 has no Long Tasks API; frame gaps still cover it. */ }

  // Times every worker RPC request, from postMessage until its success or
  // failure is dispatched, as [task, start, end, ok].
  if (typeof Worker === 'function') {
    const NativeWorker = Worker;
    const open = new WeakMap<Worker, Map<unknown, PendingTask>>();
    const close = (worker: Worker, id: unknown, ok: number) => {
      const byId = open.get(worker);
      const request = byId && byId.get(id);
      if (!request) return;
      byId.delete(id);
      probe.pendingTasks.delete(request);
      probe.workerTasks.push([request[0], request[1], now(), ok]);
    };
    const post = NativeWorker.prototype.postMessage as
      (this: Worker, message: unknown, options?: Transferable[] | StructuredSerializeOptions) => void;
    type Request = { kind?: string; task?: string; id?: unknown; payload?: { sources?: Source[] } };
    NativeWorker.prototype.postMessage = function (message: Request,
      ...rest: [options?: Transferable[] | StructuredSerializeOptions]) {
      if (!message || message.kind !== 'request' || typeof message.task !== 'string') {
        return post.call(this, message, ...rest);
      }
      const request: PendingTask = [message.task, now()];
      const result = post.call(this, message, ...rest);
      if (phase === 'seed' && message.task === 'search.prewarm') {
        prewarmSources = message.payload?.sources ?? [];
      }
      let byId = open.get(this);
      if (!byId) open.set(this, byId = new Map());
      byId.set(message.id, request);
      probe.pendingTasks.add(request);
      return result;
    };
    const terminate = NativeWorker.prototype.terminate;
    NativeWorker.prototype.terminate = function () {
      const byId = open.get(this);
      if (byId) for (const id of Array.from(byId.keys())) close(this, id, 0);
      return terminate.call(this);
    };
    window.Worker = function (url: string | URL, options?: WorkerOptions) {
      const worker = new NativeWorker(url, options);
      worker.addEventListener('message', (event) => {
        const data = event.data;
        if (data?.kind === 'progress' && open.get(worker)?.get(data.id)?.[0] === 'm3u.load') {
          const chunk = data.chunk;
          const stats = probe.liveDelivery ??= { blocks: 0, compactRows: 0, plainRows: 0, exceptionRows: 0, bufferBytes: 0 };
          if (chunk.kind === 'channelBlock') {
            const { days, ends, exceptions } = chunk.block;
            stats.blocks++;
            stats.compactRows += days.length - exceptions.size;
            stats.plainRows += exceptions.size;
            stats.exceptionRows += exceptions.size;
            stats.bufferBytes += ends.byteLength + days.byteLength;
          } else if (chunk.kind === 'channels') stats.plainRows += chunk.channels.length;
        }
        if (data && (data.kind === 'success' || data.kind === 'failure')) {
          close(worker, data.id, data.kind === 'success' ? 1 : 0);
        }
      });
      return worker;
    } as unknown as typeof Worker;
    window.Worker.prototype = NativeWorker.prototype;
  }

  const watchers: Array<{
    name: string; predicate(): boolean; resolve(time: number): void; reject(error: Error): void;
    armedAt: number; seenAt: number;
  }> = [];
  let lastFrame = 0;
  const tick = () => {
    const time = now();
    if (lastFrame && time - lastFrame > 50) probe.gaps.push([lastFrame, time - lastFrame]);
    lastFrame = time;
    for (let index = watchers.length - 1; index >= 0; index--) {
      const watcher = watchers[index];
      if (watcher.seenAt) {
        watchers.splice(index, 1);
        probe.marks[watcher.name] = time;
        probe.marks[`${watcher.name}Dom`] = watcher.seenAt;
        watcher.resolve(time);
        continue;
      }
      let met = false;
      try {
        met = watcher.predicate();
      } catch { /* The DOM may be mid-render. */ }
      if (met) watcher.seenAt = time;
      else if (time - watcher.armedAt > config.watchTimeoutMs) {
        watchers.splice(index, 1);
        watcher.reject(new Error(`Timed out waiting for ${watcher.name}`));
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  // Main-thread stretches with no idle period. Sliced background work yields
  // between short tasks, so neither a long task nor a log event shows it,
  // but its tasks run back to back for seconds; rendering and key handling
  // leave idle time between frames.
  const busySpans: Array<[number, number]> = [];
  let idleUntil = now();
  const idle = requestIdleCallback.bind(window);
  const onIdle = (deadline: IdleDeadline) => {
    const time = now();
    if (time > idleUntil) busySpans.push([idleUntil, time]);
    idleUntil = time + deadline.timeRemaining();
    idle(onIdle);
  };
  idle(onIdle);
  // Source writes and closing Search can queue another prewarm after the
  // worker idles out. Don't count the probe's own recurring idle callback.
  const queuedIdle = new Set<number>();
  if (phase === 'seed') {
    window.requestIdleCallback = (callback, options) => {
      const handle = idle(deadline => {
        queuedIdle.delete(handle);
        callback(deadline);
      }, options);
      queuedIdle.add(handle);
      return handle;
    };
    if (typeof window.cancelIdleCallback === 'function') {
      const cancel = window.cancelIdleCallback.bind(window);
      window.cancelIdleCallback = handle => {
        queuedIdle.delete(handle);
        cancel(handle);
      };
    }
  }
  const longestBusyMs = (windowMs: number) => {
    const time = now();
    while (busySpans.length && busySpans[0][1] <= time - windowMs) busySpans.shift();
    let longest = Math.max(0, time - idleUntil);
    for (const [start, end] of busySpans) longest = Math.max(longest, end - start);
    return longest;
  };
  const watch = (name: string, predicate: () => boolean) => new Promise<number>((resolve, reject) => {
    watchers.push({ name, predicate, resolve, reject, armedAt: now(), seenAt: 0 });
  });
  // Queued as a task, the probe input waits behind whatever holds the main
  // thread, as a real key or keystroke would.
  const nextTask = () => new Promise(resolve => setTimeout(resolve, 0));
  const visible = (element: HTMLElement | null): element is HTMLElement => !!element
    && !element.classList.contains('hidden')
    && element.style.display !== 'none';
  const ringSignature = () => Array.from(document.querySelectorAll('.focused'))
    .map(element => element.getAttribute('data-key') || element.id || element.className)
    .join('|');
  const pressKey = async (name: string, key: string, keyCode: number) => {
    await nextTask();
    const before = ringSignature();
    probe.marks[`${name}KeyAt`] = now();
    document.dispatchEvent(new KeyboardEvent('keydown', { key, keyCode, bubbles: true }));
    await watch(name, () => ringSignature() !== before);
  };
  const click = (selector: string) => {
    const target = document.querySelector(selector);
    if (!target) throw new Error(`Missing ${selector}`);
    const rect = target.getBoundingClientRect();
    target.dispatchEvent(new MouseEvent('click', {
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      bubbles: true,
    }));
  };
  const searchView = () => document.querySelector('#view-search .search-view');
  const searchSettled = (query: string) => {
    const view = searchView();
    return !!view
      && visible(document.getElementById('view-search'))
      && view.getAttribute('data-search-query') === query
      && view.getAttribute('data-search-pending') === 'false';
  };
  const SEARCH_RESULTS = '.catalog-tile, .search-channel-tile, .search-program-row';
  const typeQuery = async (name: string, query: string, ready: () => boolean) => {
    await nextTask();
    const input = document.querySelector<HTMLInputElement>('.tab-bar-search-input')!;
    input.value = query;
    probe.marks[`${name}TypedAt`] = now();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const echoed = watch(`${name}Echo`, () => input.value === query);
    await Promise.all([echoed, watch(name, ready)]);
  };
  const openSearch = async () => {
    await nextTask();
    probe.marks.searchClickAt = now();
    click('[data-section="search"]');
    await watch('searchInputReady', () => {
      const input = document.querySelector('.tab-bar-search-input');
      return !!document.querySelector('.tab-bar-search.expanded')
        && document.activeElement === input;
    });
  };
  const searchComplete = () => searchSettled(config.needle)
    && searchView()?.getAttribute('data-search-partial') === 'false';
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  // prewarm.completed precedes persistence, and a held source can commit its
  // own index without a persist event. Check the committed metadata and keys
  // together without reading the large source or index bodies.
  const seedCaches = () => new Promise<{ complete: boolean; coverage: string } | null>(resolve => {
    const sources = prewarmSources.filter(source => source.store !== 'catalog-cache' || baseFlow === 'searchSteady');
    const movie = prewarmSources.find(source => source.store === 'catalog-cache' && source.key.endsWith('|vod_all'));
    if (!sources.some(source => source.store === 'playlist-cache')
      || !sources.some(source => source.store === 'epg-cache')
      || (baseFlow !== 'm3u' && !movie)
      || (baseFlow === 'searchSteady' && !sources.some(source => source.key.endsWith('|series_all')))) {
      resolve(null);
      return;
    }
    const movies: string[] = [];
    if (baseFlow === 'xtreamMovies' && movie) {
      const account = movie.key.slice(0, -'vod_all'.length);
      const rails = document.querySelectorAll('#view-movies [data-rail-key^="cat:"]:not([data-rail-pending])');
      if (!rails.length) {
        resolve(null);
        return;
      }
      movies.push(`${account}vod_categories`);
      for (const rail of Array.from(rails)) {
        movies.push(`${account}vod_streams|${rail.getAttribute('data-rail-key')!.slice(4)}`);
      }
    }
    const open = indexedDB.open('iptv');
    open.onupgradeneeded = () => open.transaction!.abort();
    open.onerror = () => resolve(null);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction(['cache-meta', 'search-index-cache', 'playlist-cache', 'epg-cache', 'catalog-cache']);
        const meta = tx.objectStore('cache-meta');
        const records = sources.map(source => meta.get(`entry:${source.store}:${source.key}`));
        const heads = [...sources, ...movies.map(key => ({ store: 'catalog-cache', key }))].map(({ store, key }) => {
          const cache = tx.objectStore(store);
          const flat = cache.count(key);
          const split = store === 'catalog-cache' ? cache.count([key, -1]) : null;
          return () => flat.result > 0 || !!split?.result;
        });
        const indexes = tx.objectStore('search-index-cache').getAllKeys();
        tx.onabort = () => resolve(null);
        tx.oncomplete = () => {
          const present = heads.map(check => check());
          const indexed = sources.map(({ store, key, timestamp }, i) => {
            const version = records[i].result?.timestamp;
            return typeof version === 'number' && (timestamp === undefined || version === timestamp)
              && indexes.result.some(id => typeof id === 'string' && id.startsWith(`${store}|${key}|${version}|`));
          });
          // Independent seeds have different timestamps. Compare effective
          // cache hits, not the timestamps or the provider URLs.
          const coverage = JSON.stringify([present, indexed, movies.map(key => key.slice(key.indexOf('|') + 1))]);
          resolve({ complete: present.every(Boolean) && indexed.every(Boolean), coverage });
        };
      } catch {
        resolve(null);
      } finally {
        db.close();
      }
    };
  });
  // Background work after launch (EPG, cache writes, Search prewarm) has gone
  // quiet: true, false on timeout, or null while it is still running.
  const busy = /^(search\.|epg\.|xmltv\.|worker\.|playlist\.|xtream\.)/;
  const quietSince = (started: number) => {
    const lastEvent = Object.keys(probe.events)
      .filter(name => busy.test(name))
      .reduce((latest, name) => Math.max(latest, probe.events[name].last), 0);
    const quiet = probe.workers === 0 && now() - lastEvent >= config.quietMs
      && longestBusyMs(config.quietMs) <= config.quietMaxBusyMs;
    if (now() - started >= config.minSettleMs && quiet) return true;
    if (now() - started >= config.settleTimeoutMs) return false;
    return null;
  };
  const waitForQuiet = async () => {
    const started = now();
    for (;;) {
      await sleep(250);
      const settled = quietSince(started);
      if (settled !== null) return settled;
    }
  };
  const waitForSeed = async () => {
    const started = now();
    const events = probe.events;
    let checked = -1;
    let verified = -1;
    for (;;) {
      await sleep(250);
      if (now() - started >= config.settleTimeoutMs) return false;
      if (probe.workers || probe.pendingTasks.size || queuedIdle.size) continue;
      if (quietSince(started)) {
        const generation = probe.workerTasks.length;
        const state = await Promise.race([seedCaches(), sleep(config.quietMs).then(() => null)]);
        if (probe.workers || probe.pendingTasks.size || queuedIdle.size || generation !== probe.workerTasks.length) continue;
        probe.seedCoverage = state?.coverage;
        return playlistWritten && !events['epg.xmltv.load.failed']
          && !events['search.index.persist.failed'] && !events['xtream.cache.write.failed']
          && !events['persistence.cache.write.failed'];
      }
      if (!workerIdled || !playlistWritten || !events['epg.xmltv.load.completed']
        || !events['search.index.prewarm.completed']
        || probe.workerTasks.some(task => !task[3])
        || Object.keys(events).some(name => (busy.test(name) || name.startsWith('persistence.')) && name.endsWith('.failed'))
        || longestBusyMs(config.quietMs) > config.quietMaxBusyMs) continue;
      // Recheck after the asynchronous read. A new task invalidates the
      // result, and an unavailable or stalled database keeps the old window.
      const generation = probe.workerTasks.length;
      if (verified === generation) return true;
      if (checked === generation) continue;
      checked = generation;
      void seedCaches().then(state => {
        if (state?.complete && probe.workerTasks.length === generation) {
          probe.seedCoverage = state.coverage;
          verified = generation;
        }
      });
    }
  };
  // Presses Up and Down in turn every keyIntervalMs until the background goes
  // quiet. Each latency runs from when the key was due, so a key that waits
  // behind a long task counts that wait, as a user's would.
  const pressKeysUntilQuiet = async () => {
    const started = now();
    probe.marks.keysStart = started;
    let due = started + config.keyIntervalMs;
    for (let index = 0; ; index++) {
      await sleep(Math.max(0, due - now()));
      const before = ringSignature();
      const up = index % 2 === 0;
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: up ? 'ArrowUp' : 'ArrowDown',
        keyCode: up ? 38 : 40,
        bubbles: true,
      }));
      const shown = await watch('keyTrain', () => ringSignature() !== before);
      probe.keyLatencies.push(shown - due);
      const settled = quietSince(started);
      if (settled !== null) {
        probe.marks.keysEnd = now();
        probe.marks.settled = settled ? 1 : 0;
        return;
      }
      due = Math.max(due + config.keyIntervalMs, now());
    }
  };
  // The first launch of a Warm flow only fills the caches the measured
  // launch boots from, then reports whether its background work finished.
  const seed = async () => {
    await watch('liveVisible', liveReady);
    if (baseFlow === 'xtreamMovies') {
      await nextTask();
      click('[data-section="movies"]');
      await watch('moviesVisible', moviesReady);
    }
    // Search caches the whole catalogs and stores every source's index.
    if (baseFlow === 'searchSteady') {
      await openSearch();
      await typeQuery('seedSearch', config.needle, searchComplete);
      // An open Search holds the Worker, which the quiet check waits out.
      await nextTask();
      click('[data-section="live"]');
      await watch('seedLive', liveReady);
    }
    probe.seeded = await waitForSeed();
  };

  // The app's own UI is up: the docked tab bar over a real view, rows or not.
  const appReady = () => document.body.classList.contains('tabbar-docked')
    && Array.from(document.querySelectorAll<HTMLElement>('.view')).some(visible);

  const liveReady = () => visible(document.getElementById('view-channels'))
    && !!document.querySelector('#view-channels .channel-item');

  const moviesReady = () => {
    const view = document.getElementById('view-movies');
    return visible(view)
      && !view.querySelector('.catalog-loading')
      && !!view.querySelector('.catalog-tile[data-item-id]');
  };

  const run = async () => {
    if (probe.phase === 'seed') {
      await seed();
      return;
    }
    // A launch of its own: the key would change what the other metrics time.
    if (config.appOnly) {
      await watch('appVisible', appReady);
      // The first key the app answers, rows or not: Up reaches the tab bar.
      await pressKey('appInteractive', 'ArrowUp', 38);
      return;
    }
    await watch('liveVisible', liveReady);
    await pressKey('liveInteractive', 'ArrowDown', 40);
    if (baseFlow === 'm3u') {
      await pressKeysUntilQuiet();
      return;
    }
    if (baseFlow === 'xtreamMovies') {
      await nextTask();
      probe.marks.moviesClickAt = now();
      click('[data-section="movies"]');
      await watch('moviesVisible', moviesReady);
      await pressKey('moviesInteractive', 'ArrowDown', 40);
      await pressKeysUntilQuiet();
      return;
    }
    if (baseFlow === 'searchSteady') {
      probe.marks.settled = await waitForQuiet() ? 1 : 0;
    }
    await openSearch();
    await typeQuery('firstCandidate', config.needle, () =>
      searchSettled(config.needle) && !!searchView()?.querySelector(SEARCH_RESULTS));
    // Channels and programs answer first; movies and series join once indexed.
    await watch('allResults', searchComplete);
    probe.hits = {
      channels: document.querySelectorAll(
        '#view-search .search-channel-tile',
      ).length,
      movies: document.querySelectorAll('#view-search [data-search-virtual="movies"] .catalog-tile').length,
      series: document.querySelectorAll('#view-search [data-search-virtual="series"] .catalog-tile').length,
    };
    await typeQuery('broadQuery', 'movie', () =>
      searchSettled('movie') && !!searchView()?.querySelector(SEARCH_RESULTS));
    await typeQuery('noMatchQuery', 'zzzz-no-match', () =>
      searchSettled('zzzz-no-match') && !!searchView()?.querySelector('.search-empty'));
  };

  run().then(() => {
    probe.done = true;
  }, (error) => {
    probe.error = String(error && error.stack || error);
    probe.done = true;
  });
}

export function disableInteractivePlayback() {
  const media = HTMLMediaElement.prototype;
  media.load = function () { /* no-op */ };
  media.play = function () { return Promise.resolve(); };
}

// Page init script: delays IndexedDB read results and write commits to model
// a TV's slower CPU and storage. Cursor steps run at once because cursor.continue()
// must be called while the transaction is still active. Workers are not
// covered; Playwright init scripts run only in the page.
export function installIdbLatency(config: InteractiveDevice & { fsyncMs: number }) {
  if (typeof IDBRequest === 'undefined') return;
  const counts = { reads: 0, commits: 0 };
  window.__idbLatency = counts;
  const readTransactions = new WeakSet<EventTarget>();
  // Only a transaction that wrote something reaches the disk on commit.
  const dirty = new WeakSet<IDBTransaction>();
  const markWrites = <T extends IDBObjectStore | IDBCursor>(proto: T, names: (keyof T)[]) => {
    type Write = (this: IDBObjectStore | IDBCursor, ...args: unknown[]) => IDBRequest<unknown>;
    const writes = proto as Record<keyof T, Write>;
    for (const name of names) {
      const original = writes[name];
      writes[name] = function (...args) {
        const request = original.apply(this, args);
        dirty.add('transaction' in this ? this.transaction : request.transaction!);
        return request;
      };
    }
  };
  markWrites(IDBObjectStore.prototype, ['put', 'add', 'delete', 'clear']);
  if (typeof IDBCursor !== 'undefined') markWrites(IDBCursor.prototype, ['update', 'delete']);
  const delayFor = (target: EventTarget, type: string) => {
    if (type === 'success' && target instanceof IDBRequest) {
      if (typeof IDBCursor !== 'undefined' && target.result instanceof IDBCursor) return 0;
      if (target.transaction && target.transaction.mode !== 'readonly') return 0;
      counts.reads++;
      // A success callback can enqueue more requests only in this task.
      // When the caller waits for the transaction, delay completion instead.
      if (target.transaction?.oncomplete) {
        readTransactions.add(target.transaction);
        return 0;
      }
      return config.idbReadMs;
    }
    if (type === 'complete' && readTransactions.has(target)) return config.idbReadMs;
    if (type === 'complete' && target instanceof IDBTransaction && dirty.has(target)) {
      dirty.delete(target);
      counts.commits++;
      return config.idbCommitMs + config.fsyncMs;
    }
    return 0;
  };
  type Listener = EventListenerOrEventListenerObject | null;
  const wrapped = new WeakMap<EventListener, Record<string, EventListener>>();
  const wrap = (type: string, listener: Listener) => {
    if (typeof listener !== 'function') return listener;
    let byType = wrapped.get(listener);
    if (!byType) wrapped.set(listener, byType = {});
    if (!byType[type]) {
      byType[type] = function (this: EventTarget, event: Event) {
        const ms = delayFor(this, type);
        if (ms <= 0) return listener.call(this, event);
        setTimeout(() => listener.call(this, event), ms);
        return undefined;
      };
    }
    return byType[type];
  };
  const patch = (proto: EventTarget, type: string) => {
    const handler = 'on' + type;
    const descriptor = Object.getOwnPropertyDescriptor(proto, handler)!;
    const originals = new WeakMap<EventTarget, Listener>();
    Object.defineProperty(proto, handler, {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() { return originals.has(this) ? originals.get(this) : descriptor.get!.call(this); },
      set(listener: Listener) {
        originals.set(this, listener);
        descriptor.set!.call(this, wrap(type, listener));
      },
    });
    const add = proto.addEventListener;
    const remove = proto.removeEventListener;
    proto.addEventListener = function (eventType, listener, options) {
      return add.call(this, eventType, eventType === type ? wrap(type, listener) : listener, options);
    };
    proto.removeEventListener = function (eventType, listener, options) {
      return remove.call(this, eventType, eventType === type ? wrap(type, listener) : listener, options);
    };
  };
  patch(IDBRequest.prototype, 'success');
  patch(IDBTransaction.prototype, 'complete');
}

// Polled while the run is in flight, so it copies as little as it can on the
// throttled page thread.
export function readInteractiveProbeStatus() {
  const probe = window.__interactiveProbe;
  return probe ? {
    done: probe.done === true,
    error: probe.error,
    atMs: performance.now(),
    pending: [...new Set(Array.from(probe.pendingTasks, request => request[0]))],
  } : null;
}

export function readInteractiveProbe(): InteractiveProbeRaw | null {
  const probe = window.__interactiveProbe;
  if (!probe) return null;
  // The app renders only the current view, so a Live list hidden behind
  // another view may still hold the rows it had when it was left; the
  // count the playlist load reported stands in for it then.
  const live = document.getElementById('view-channels');
  return {
    done: probe.done,
    error: probe.error,
    flow: probe.flow,
    phase: probe.phase,
    seeded: probe.seeded === true,
    seedCoverage: probe.seedCoverage,
    keyLatencies: probe.keyLatencies,
    marks: probe.marks,
    events: probe.events,
    gaps: probe.gaps,
    longTasks: probe.longTasks,
    longTaskSupported: probe.longTaskSupported,
    workerTasks: probe.workerTasks,
    liveDelivery: probe.liveDelivery,
    hits: probe.hits || null,
    programmes: probe.programmes ?? null,
    indexedProgrammes: probe.indexedProgrammes ?? null,
    dropped: probe.dropped ?? null,
    idb: window.__idbLatency || null,
    channels: live && !live.classList.contains('hidden')
      ? Math.round(Number.parseFloat(
        live.querySelector<HTMLElement>('.channel-list-spacer')?.style.height || '0',
      ) / 88)
      : probe.loadedChannels ?? null,
  };
}
