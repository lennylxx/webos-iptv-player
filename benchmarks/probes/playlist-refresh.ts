import { type RefreshEvents } from '../suites/playlist-refresh.ts';


export interface RefreshTarget {
  from: number;
  channels: number;
  round: number;
  intervalMs: number | null;
}

interface RefreshTimers extends RefreshEvents {
  fire(maxDelay: number): number;
  waitForIdle(from: number, timeoutMs: number): Promise<void>;
}

declare global {
  interface Window {
    __benchmarkRefreshTimers?: RefreshTimers;
  }
}

export function installRefreshIntervals({ playlistHours, guideHours }: { playlistHours: number; guideHours: number }) {
  localStorage.setItem('iptv_playlist_refresh_interval_hours', JSON.stringify(playlistHours));
  localStorage.setItem('iptv_epg_refresh_interval_hours', JSON.stringify(guideHours));
  // The refresh is followed through its info-level log events.
  localStorage.removeItem('iptv_log_level');
}

// Only PlaylistRefresher.schedule's callback (bundled or unminified) can
// stand in for six hours passing. Keep every other timer on the real clock.
export function refreshTimerShimSource() {
  return `(${installRefreshTimerShim.toString()})();`;
}

function installRefreshTimerShim() {
  if (window.__benchmarkRefreshTimers) return;
  var realSetTimeout = (window as Window).setTimeout;
  var realClearTimeout = (window as Window).clearTimeout;
  var long: Record<string, { callback: (...args: unknown[]) => void; args: unknown[]; delay: number }> = {};
  var state: RefreshTimers = { events: [], arms: [], fire: fire, waitForIdle: waitForIdle };
  window.__benchmarkRefreshTimers = state;
  (window as Window).setTimeout = function (callback, delay) {
    if (typeof callback !== 'function' || !(Number(delay) >= 3600000)
        || !/^\(\)=>\{this\.timer=null(?:,!this\.host\.loading\(\)&&|;if\(this\.host\.loading\(\)\)return;void)this\.queue\(\);?\}$/
          .test(Function.prototype.toString.call(callback).replace(/\s/g, ''))) {
      return realSetTimeout.apply(window, arguments as unknown as Parameters<typeof realSetTimeout>);
    }
    var args: unknown[] = Array.prototype.slice.call(arguments, 2);
    var id = realSetTimeout.call(window, function () {
      delete long[id];
      callback.apply(window, args);
    }, delay);
    long[id] = { callback: callback as (...args: unknown[]) => void, args: args, delay: Number(delay) };
    state.arms.push({ delay: Number(delay), events: state.events.length });
    return id;
  };
  (window as Window).clearTimeout = function (id) {
    delete long[id!];
    return realClearTimeout.call(window, id);
  };
  function fire(maxDelay: number) {
    var ids = Object.keys(long).filter(function (id) { return long[id].delay <= maxDelay; });
    if (ids.length !== 1) return 0;
    var id = ids[0];
    var timer = long[id];
    delete long[id];
    realClearTimeout.call(window, Number(id));
    realSetTimeout.call(window, function () { timer.callback.apply(window, timer.args); }, 0);
    return 1;
  }
  // The prewarm logs before persisting its indexes. Require the entire
  // batch and a real idle exit of that Worker, not just a quiet page.
  var worker = '';
  var cache = -1;
  var missingCatalogs = 0;
  var built: number | null = null;
  var idle = false;
  var notify: (() => void) | undefined;
  function observe(args: IArguments) {
    var tag = args[0];
    if (tag !== '[AppWorker]' && tag !== '[CacheStorage]' && tag !== '[SearchIndex]') return;
    var fields: Record<string, string> = Object.create(null);
    for (var i = 1; i < args.length; i++) {
      if (typeof args[i] !== 'string') continue;
      var pair = /^(\w+)=([\w.-]+)$/.exec(args[i]);
      if (pair) fields[pair[1]] = pair[2];
    }
    var event = fields.event;
    if (event === 'worker.lifecycle.created') {
      worker = /^\d+$/.test(fields.generation) ? fields.generation : '';
      built = null;
      idle = false;
    } else if (event === 'playlist.cache.write.completed') {
      cache = state.events.length - 1;
      missingCatalogs = 0;
      built = null;
      idle = false;
    } else if (event === 'search.index.prewarm.skipped' && fields.reason === 'missing' && fields.source === 'catalog-cache') {
      // The Live-only fixture has no movie or series list to index.
      missingCatalogs++;
    } else if (event === 'search.index.prewarm.completed') {
      built = worker && fields.reason === 'playlist' && fields.skipped === String(missingCatalogs)
        && /^\d+$/.test(fields.built) ? Number(fields.built) : null;
      idle = false;
    } else if (event === 'search.index.persist.completed') {
      built = built !== null && built > 0 && fields.count === String(built) ? 0 : null;
    } else if (event === 'worker.lifecycle.terminated') {
      idle = !!worker && fields.generation === worker && built === 0 && fields.reason === 'idle';
      worker = '';
      if (idle && notify) notify();
    } else if (/^(worker\.lifecycle\.failed|search\.index\.|playlist\.cache\.write\.)/.test(event)) {
      if (event === 'worker.lifecycle.failed') worker = '';
      cache = -1;
      built = null;
      idle = false;
    }
  }
  function waitForIdle(from: number, timeoutMs: number) {
    return new Promise<void>(function (resolve) {
      var timer = realSetTimeout.call(window, done, timeoutMs);
      function done() {
        realClearTimeout.call(window, timer);
        notify = undefined;
        resolve();
      }
      notify = function () {
        if (cache >= from && idle) done();
      };
      notify();
    });
  }
  (['log', 'warn', 'error'] as const).forEach(function (level) {
    var real = console[level];
    console[level] = function () {
      var text = Array.prototype.join.call(arguments, ' ');
      if (text.indexOf('event=playlist.') >= 0) state.events.push(text);
      observe(arguments);
      return real.apply(console, arguments as unknown as Parameters<typeof real>);
    };
  });
}

export function waitForRefreshIdle({ from, timeoutMs }: { from: number; timeoutMs: number }) {
  return window.__benchmarkRefreshTimers!.waitForIdle(from, timeoutMs);
}

export function fireRefreshTimers(maxDelayMs: number): number {
  return window.__benchmarkRefreshTimers!.fire(maxDelayMs);
}

export function readRefreshEvents(): RefreshEvents {
  const state = window.__benchmarkRefreshTimers!;
  return { events: state.events.slice(), arms: state.arms.slice() };
}
