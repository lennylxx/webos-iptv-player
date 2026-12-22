// @vitest-environment jsdom
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { installInteractiveProbe, type InteractiveProbeConfig } from './interactive.ts';
import { restoreStorage } from '../driver/warm-cache.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.__interactiveProbe;
  document.body.replaceChildren();
});

it('rejects reuse without modifying web storage when an old database lacks the playlist store', async () => {
  const factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory);
  await new Promise<void>((resolve, reject) => {
    const open = factory.open('iptv');
    open.onupgradeneeded = () => open.result.createObjectStore('other');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => { open.result.close(); resolve(); };
  });
  await expect(restoreStorage({ origin: location.origin, local: [['fixture', 'x']], session: [] })).resolves.toBe(false);
  expect(localStorage.getItem('fixture')).toBeNull();
});

async function launch(flow: InteractiveProbeConfig['flow'], missing = '', phase: 'seed' | 'measure' = 'seed') {
  const sources = [
    { store: 'playlist-cache', key: 'p', timestamp: 1 },
    { store: 'epg-cache', key: 'g', timestamp: 1 },
    ...flow === 'm3uWarm' ? [] : [
      { store: 'catalog-cache', key: 'a|vod_all' },
      { store: 'catalog-cache', key: 'a|series_all' },
    ],
  ];
  const factory = new IDBFactory();
  await new Promise<void>((resolve, reject) => {
    const open = factory.open('iptv');
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => {
      const meta = open.result.createObjectStore('cache-meta');
      const indexes = open.result.createObjectStore('search-index-cache');
      const catalog = open.result.createObjectStore('catalog-cache');
      for (const { store, key } of sources) {
        if (store === 'catalog-cache' && flow !== 'searchSteadyWarm') continue;
        if (store === 'catalog-cache') catalog.put({}, [key, -1]);
        else open.result.createObjectStore(store).put({}, key);
        meta.put({ timestamp: 1 }, `entry:${store}:${key}`);
        indexes.put({}, `${store}|${key}|${key === missing ? 0 : 1}|v1`);
      }
      if (flow === 'xtreamMoviesWarm') {
        catalog.put({}, 'a|vod_categories');
        if (missing !== 'rail') catalog.put({}, 'a|vod_streams|0');
      }
    };
    open.onsuccess = () => { open.result.close(); resolve(); };
  });
  vi.stubGlobal('indexedDB', factory);
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance', 'requestAnimationFrame'] });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  let queued: IdleRequestCallback | undefined;
  vi.stubGlobal('cancelIdleCallback', () => { queued = undefined; });
  vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback, options?: IdleRequestOptions) => {
    if (options) queued = callback;
    else setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 50 }), 20);
    return 1;
  });
  vi.stubGlobal('Worker', class extends EventTarget {
    postMessage() {}
    terminate() {}
  });
  document.body.insertAdjacentHTML('beforeend', `
    <div id="view-channels"><div class="channel-item"></div></div>
    <div data-section="movies"></div><div data-section="search"></div><div data-section="live"></div>
    <div id="view-movies"><div data-rail-key="cat:0"><div class="catalog-tile" data-item-id="1"></div></div></div>
    <div class="tab-bar-search expanded"><input class="tab-bar-search-input"></div>
    <div id="view-search"><div class="search-view" data-search-query="q"
      data-search-pending="false" data-search-partial="false"></div></div>`);
  document.querySelector<HTMLInputElement>('input')!.focus();
  const config: InteractiveProbeConfig = {
    flow, needle: 'q', phase, quietMs: 3000, quietMaxBusyMs: 1000, minSettleMs: 6000,
    keyIntervalMs: 500, watchTimeoutMs: 10000, settleTimeoutMs: 12000,
  };
  new Function('config', `(${installInteractiveProbe})(config)`)(config);
  const probe = window.__interactiveProbe!;
  const worker = new Worker('worker.js');
  const prewarm = () => {
    console.log('event=worker.lifecycle.created');
    worker.postMessage({ kind: 'request', task: 'search.prewarm', id: 1, payload: { sources } });
    worker.dispatchEvent(new MessageEvent('message', { data: { kind: 'success', id: 1 } }));
    console.log('event=search.index.prewarm.completed');
    console.log('event=worker.lifecycle.terminated', 'reason=idle');
  };
  if (missing !== 'playlist') console.log('event=playlist.cache.write.completed');
  console.log('event=epg.xmltv.load.completed', 'programmes=1');
  prewarm();
  return { probe, worker, prewarm, flush: () => queued!({ didTimeout: false, timeRemaining: () => 50 }) };
}

it('counts compact rows separately from plain batches and inline exceptions', async () => {
  const { worker, probe } = await launch('m3uWarm');
  worker.postMessage({ kind: 'request', task: 'm3u.load', id: 2 });
  const emit = (chunk: object) => worker.dispatchEvent(new MessageEvent('message', {
    data: { kind: 'progress', id: 2, chunk },
  }));
  emit({ kind: 'channels', channels: [{}, {}] });
  emit({ kind: 'channelBlock', block: {
    days: new Uint8Array(4), ends: new Uint16Array(28), exceptions: new Map([[0, {}]]),
  } });
  expect(probe.liveDelivery).toEqual({ blocks: 1, compactRows: 3, plainRows: 3, exceptionRows: 1, bufferBytes: 60 });
});

it.each(['m3uWarm', 'xtreamMoviesWarm', 'searchSteadyWarm'] as const)(
  'ends %s early only after the queued prewarm has drained', async flow => {
    const { probe, prewarm, flush } = await launch(flow);
    window.requestIdleCallback(prewarm, { timeout: 5000 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(probe.done).toBe(false);
    flush();
    await vi.advanceTimersByTimeAsync(2000);
    expect(probe).toMatchObject({ done: true, seeded: true, error: null });
  },
);

it.each([
  ['m3uWarm', 'g'], ['xtreamMoviesWarm', 'rail'], ['searchSteadyWarm', 'a|series_all'], ['m3uWarm', 'playlist'],
] as const)('keeps the conservative window for %s without %s', async (flow, missing) => {
  const { probe } = await launch(flow, missing);
  await vi.advanceTimersByTimeAsync(6000);
  expect(probe.done).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(probe).toMatchObject({ done: true, seeded: missing !== 'playlist', error: null });
});

it('distinguishes an outdated search index from a current one after the quiet window', async () => {
  const { probe } = await launch('m3uWarm', 'g');
  await vi.advanceTimersByTimeAsync(7000);
  expect(probe.seeded).toBe(true);
  expect(JSON.parse(probe.seedCoverage!)).toEqual([[true, true], [true, false], []]);
});

it('does not let an earlier commit hide a failed replacement', async () => {
  const { probe } = await launch('m3uWarm');
  console.warn('event=playlist.cache.write.failed');
  await vi.advanceTimersByTimeAsync(7000);
  expect(probe).toMatchObject({ done: true, seeded: false });
});

it('times out rather than declaring a pending worker request quiet', async () => {
  const { probe, worker } = await launch('m3uWarm');
  worker.postMessage({ kind: 'request', task: 'search.persist', id: 2 });
  await vi.advanceTimersByTimeAsync(13000);
  expect(probe).toMatchObject({ done: true, seeded: false });
});

it('ignores canceled idle work and drains requests from a terminated worker before fallback', async () => {
  const { probe, worker } = await launch('m3uWarm');
  const handle = window.requestIdleCallback(() => {}, { timeout: 5000 });
  window.cancelIdleCallback(handle);
  worker.postMessage({ kind: 'request', task: 'search.prewarm', id: 2 });
  worker.terminate();
  expect(probe.pendingTasks.size).toBe(0);
  await vi.advanceTimersByTimeAsync(5000);
  expect(probe.done).toBe(false);
  await vi.advanceTimersByTimeAsync(2000);
  expect(probe).toMatchObject({ done: true, seeded: true });
});

it('still observes the full steady Search window on the measured launch', async () => {
  const { probe } = await launch('searchSteadyWarm', '', 'measure');
  document.addEventListener('keydown', () => {
    document.querySelector('.channel-item')!.classList.add('focused');
  }, { once: true });
  await vi.advanceTimersByTimeAsync(6000);
  expect(probe.marks.liveInteractive).toBeGreaterThan(0);
  expect(probe.marks.searchClickAt).toBeUndefined();
  await vi.advanceTimersByTimeAsync(500);
  expect(probe.marks.searchClickAt - probe.marks.liveInteractive).toBeGreaterThanOrEqual(6000);
});
