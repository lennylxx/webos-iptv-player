import { FIXTURE_FORMATS, waitForPlaylistLoaded, waitForStartupSettled } from './benchmark-suite.mjs';

// Memory a view keeps after the user leaves it for Live. Each scenario
// settles on Live, samples the page and Worker heaps after a forced GC, does
// its work, leaves to Live as a user does, and samples again. Browser
// functions run inside the app page via `fn.toString()`, so they stay
// self-contained.

export const AFTER_LEAVE_SCENARIOS = ['phone', 'catalogs', 'search', 'guide'];

// More channels than the guide's per-channel lookup cache holds, each with a
// day and a half of half-hour programmes, under a source time offset.
export const AFTER_LEAVE_GUIDE = { channels: 2000, programmes: 72, offsetMinutes: 60 };

// The phone remote's search session lingers this long after its last query
// (CONFIG.SEARCH.COMPANION_LINGER_MS), and an idle app Worker then exits.
const PHONE_LINGER_MS = 30_000;

// After leaving, the scenario waits at least `minMs` and until no Worker is
// left, or `maxMs`; a Worker still alive then counts as retained.
const SCENARIO_WAITS = {
  phone: { minMs: PHONE_LINGER_MS + 2_000, maxMs: PHONE_LINGER_MS + 20_000 },
  catalogs: { minMs: 2_000, maxMs: 15_000 },
  search: { minMs: 2_000, maxMs: 15_000 },
  guide: { minMs: 2_000, maxMs: 15_000 },
};
// Before a scenario, the Workers a reload or the last scenario started get
// this long to finish.
const IDLE_WAIT_MS = 30_000;
const STEP_TIMEOUT_MS = 300_000;

const MIB = 1_048_576;
const round = value => Math.round(value * 10) / 10;

export function afterLeaveScenarios(value = process.env.BENCHMARK_AFTER_LEAVE_SCENARIOS) {
  if (value === undefined || value === '') return AFTER_LEAVE_SCENARIOS.slice();
  const names = value.split(',').map(name => name.trim()).filter(Boolean);
  for (const name of names) {
    if (AFTER_LEAVE_SCENARIOS.indexOf(name) < 0) {
      throw new Error(`Unknown after-leave scenario ${name}; expected ${AFTER_LEAVE_SCENARIOS.join(',')}`);
    }
  }
  if (!names.length) throw new Error('BENCHMARK_AFTER_LEAVE_SCENARIOS names no scenario');
  return AFTER_LEAVE_SCENARIOS.filter(name => names.indexOf(name) >= 0);
}

// A scenario's samples: `before` on Live, `held` with the work still shown,
// and `after` back on Live. Each holds the page heap, the summed Worker
// heaps, and the live Worker count.
export function summarizeAfterLeave({ before, held, after }) {
  const mib = bytes => round(bytes / MIB);
  return {
    pageBeforeMiB: mib(before.pageBytes),
    pageHeldMiB: mib(held.pageBytes),
    pageAfterMiB: mib(after.pageBytes),
    pageRetainedMiB: mib(after.pageBytes - before.pageBytes),
    workerBeforeMiB: mib(before.workerBytes),
    workerHeldMiB: mib(held.workerBytes),
    workerAfterMiB: mib(after.workerBytes),
    workerRetainedMiB: mib(after.workerBytes - before.workerBytes),
    workersBefore: before.workers,
    workersHeld: held.workers,
    workersAfter: after.workers,
  };
}

// A desktop browser has no Luna or bundled service. Run before the app's
// scripts with the session flag set, this fakes the service's start, as the
// phone remote end-to-end tests do, captures the app's subscription to its
// events, and answers the companion request routes, so a test can queue a
// phone command and await the app's reply. A TV uses its real service
// instead (afterLeaveStep).
export function installPhoneRemoteProbe() {
  try {
    if (sessionStorage.getItem('benchmark-phone-probe') !== '1') return;
  } catch {
    return;
  }
  const service = 'com.lennylxx.iptv.service';
  const fakePort = 16888;
  const subscribers = [];
  const queue = [];
  const waiting = new Map();
  let nextId = 1;
  function Bridge() {
    this.onservicecallback = null;
  }
  Bridge.prototype.call = function (uri) {
    const method = uri.slice(uri.lastIndexOf('/') + 1);
    if (uri.indexOf(service) >= 0 && method === 'serviceEvents') subscribers.push(this);
    const response = method === 'start' ? { returnValue: true, running: true, port: fakePort }
      : method === 'serviceEvents' ? { returnValue: true, subscribed: true }
        : { returnValue: false, errorText: `unmocked method: ${method}` };
    setTimeout(() => { if (this.onservicecallback) this.onservicecallback(JSON.stringify(response)); }, 0);
  };
  Bridge.prototype.cancel = function () {
    const index = subscribers.indexOf(this);
    if (index >= 0) subscribers.splice(index, 1);
    this.onservicecallback = null;
  };
  window.PalmServiceBridge = Bridge;

  const json = body => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  const realFetch = window.fetch;
  window.fetch = function (input, init) {
    let url = null;
    try {
      url = new URL(typeof input === 'string' ? input : input.url, location.href);
    } catch {
      url = null;
    }
    if (url && url.hostname === '127.0.0.1' && url.port === String(fakePort)) {
      const method = String((init && init.method) || (typeof input === 'object' && input.method) || 'GET')
        .toUpperCase();
      if (url.pathname === '/companion/requests' && method === 'GET') {
        return Promise.resolve(json(queue.splice(0)));
      }
      const request = /^\/companion\/requests\/(\d+)$/.exec(url.pathname);
      if (request) {
        const id = Number(request[1]);
        if (method === 'POST') {
          const answer = waiting.get(id);
          waiting.delete(id);
          if (answer) answer(JSON.parse(String(init.body)));
          return Promise.resolve(json({ ok: true }));
        }
        return Promise.resolve(json({ pending: waiting.has(id) }));
      }
      if (url.pathname === '/info') {
        return Promise.resolve(json({
          ip: '192.0.2.10',
          port: fakePort,
          setupUrl: `http://192.0.2.10:${String(fakePort)}/?token=t`,
          manualUrl: `http://192.0.2.10:${String(fakePort)}`,
          pairingCode: '0000',
        }));
      }
      return Promise.resolve(json([]));
    }
    return realFetch.apply(this, arguments);
  };

  window.__benchmarkPhone = {
    subscribed: () => subscribers.length,
    send(command, timeoutMs = 60_000) {
      const id = nextId++;
      queue.push({ id, command });
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error(`The app did not answer the phone's ${String(command.type)} command`));
        }, timeoutMs);
        waiting.set(id, (reply) => {
          clearTimeout(timer);
          resolve(reply);
        });
        for (const bridge of subscribers) {
          if (bridge.onservicecallback) bridge.onservicecallback(JSON.stringify({ event: 'companion-request' }));
        }
      });
    },
  };
}

// The port the bundled service listens on, from its side-effect-free
// heartbeat over Luna, or null. A busy usual port moves it elsewhere.
export function readServicePort() {
  return new Promise((resolve) => {
    if (typeof window.PalmServiceBridge !== 'function') {
      resolve(null);
      return;
    }
    const bridge = new window.PalmServiceBridge();
    const done = (port) => {
      clearTimeout(timer);
      bridge.onservicecallback = null;
      resolve(port);
    };
    const timer = setTimeout(() => done(null), 5000);
    bridge.onservicecallback = (message) => {
      let port = null;
      try {
        const reply = JSON.parse(message);
        if (reply.running === true && typeof reply.port === 'number') port = reply.port;
      } catch {
        port = null;
      }
      done(port);
    };
    bridge.call('luna://com.lennylxx.iptv.service/heartbeat', '{}');
  });
}

// The service's own port first, then the usual ones.
export function servicePortOrder(held, usual = []) {
  const ports = typeof held === 'number' ? [held] : [];
  for (const port of usual) if (ports.indexOf(port) < 0) ports.push(port);
  return ports;
}

export function setPhoneRemoteProbe(on) {
  if (on) sessionStorage.setItem('benchmark-phone-probe', '1');
  else sessionStorage.removeItem('benchmark-phone-probe');
}

// Makes the stored whole-catalog records older than the cache index says, so
// the Worker cannot take them as Search's catalog and Search loads the movie
// and series lists onto the page instead.
export async function staleSearchCatalogRecords(options) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const requestValue = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const tx = db.transaction('catalog-cache', 'readwrite');
    const store = tx.objectStore('catalog-cache');
    for (const suffix of ['vod_all', 'series_all']) {
      const key = `${options.accountId}|${suffix}`;
      const flat = await requestValue(store.get(key));
      const records = flat ? [flat] : await requestValue(store.getAll(IDBKeyRange.bound([key, -1], [key, Infinity])));
      if (!records.length) throw new Error(`The fixture has no ${key} record`);
      // Age the header and every block together without invalidating the snapshot.
      const timestamp = records[0].timestamp - 60_000;
      for (const record of records) {
        record.timestamp = timestamp;
        if ('updatedAt' in record) record.updatedAt = timestamp;
        store.put(record);
      }
    }
    await new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

// Replaces the guide with one for the first `channels` playlist channels,
// `programmes` half-hour programmes each, read with a source time offset, in
// the Timeline layout. Returns the settings restoreAfterLeaveGuideFixture
// puts back; the fixture install or cleanup after the phase replaces the
// guide, which is too large to hand back over a TV's debugger connection.
export async function installAfterLeaveGuideFixture(options) {
  const { playlistKey } = options;
  const halfHour = 30 * 60_000;
  const present = Math.floor(Date.now() / halfHour) * halfHour;
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const requestValue = request => new Promise((resolve, reject) => {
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
    ? [].concat(...chunks.map(chunk => chunk.channels)).slice(0, options.channels)
    : [];
  if (channels.length !== options.channels || !original) {
    db.close();
    throw new Error('The after-leave guide needs the channel and guide fixtures');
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
  const from = present - Math.floor(options.programmes / 2) * halfHour;
  channels.forEach((channel, index) => {
    const id = channel.id || `al-${String(index)}`;
    guideChannels.push([id, channel.name, '', null]);
    const flat = [];
    for (let slot = 0; slot < options.programmes; slot++) {
      const start = from + slot * halfHour;
      flat.push(start, start + halfHour, `Show ${String(index)}-${String(slot)}`, `Episode ${String(slot)}`, '', '');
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
      programmes: packBlocks(guideProgrammes, 500, entry => entry[1].length / 6),
    },
  });
  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  const saved = {
    offsets: localStorage.getItem('iptv_epg_offsets'),
    layout: localStorage.getItem('iptv_guide_layout'),
  };
  localStorage.setItem('iptv_epg_offsets', JSON.stringify({ [options.epgUrl]: options.offsetMinutes }));
  localStorage.setItem('iptv_guide_layout', JSON.stringify('timeline'));
  return saved;
}

export function restoreAfterLeaveGuideFixture(saved) {
  const restore = (key, value) => {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  };
  restore('iptv_epg_offsets', saved.offsets);
  restore('iptv_guide_layout', saved.layout);
}

// One step of a scenario: 'ready' waits for Live, 'work' does the scenario's
// work and stays in its view, and 'leave' goes back to Live as a user does.
export async function afterLeaveStep(options) {
  const { scenario, step } = options;
  const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve()));
  const shown = (selector) => {
    const element = document.querySelector(selector);
    return element && !element.classList.contains('hidden') ? element : null;
  };
  const waitFor = async (selector, timeout = 30_000) => {
    const started = Date.now();
    for (;;) {
      const element = shown(selector);
      if (element) return element;
      if (Date.now() - started > timeout) {
        throw new Error(`After-leave ${scenario} ${step}: timed out waiting for ${selector}`);
      }
      await sleep(25);
    }
  };
  const key = (name, code) => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: name, keyCode: code, bubbles: true }));
  };
  const click = (selector) => {
    const target = document.querySelector(selector);
    if (!target) throw new Error(`After-leave ${scenario} ${step}: missing ${selector}`);
    const rect = target.getBoundingClientRect();
    target.dispatchEvent(new MouseEvent('click', {
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      bubbles: true,
    }));
  };
  const live = async () => {
    await waitFor('#view-channels:not(.hidden)');
    await frame();
    await frame();
  };
  // Browse is open once its rails have settled; the populated category is
  // reached through All Categories, as the catalog suites do.
  const openCategory = async (view) => {
    click(`[data-section="${view}"]`);
    await waitFor(`#view-${view}:not(.hidden)`);
    await waitFor(`#view-${view} [data-all-categories]`);
    const started = Date.now();
    while (document.querySelector(`#view-${view} [data-rail-pending]`)) {
      if (Date.now() - started > 30_000) throw new Error(`After-leave ${view} rails never settled`);
      await sleep(25);
    }
    click(`#view-${view} [data-all-categories]`);
    await waitFor(`#view-${view} .catalog-sidebar-item[data-sidebar-key="side:c:13"]`);
    click(`#view-${view} .catalog-sidebar-item[data-sidebar-key="side:c:13"]`);
    try {
      await waitFor(`#view-${view} .catalog-grid-cell`);
    } catch (error) {
      const ring = document.querySelector(`#view-${view} .focused`);
      const chosen = ring ? ring.dataset.sidebarKey || ring.dataset.key || ring.className : 'none';
      const shown = (document.querySelector(`#view-${view}`)?.textContent || '').replace(/\s+/g, ' ').trim();
      throw new Error(`${error.message}; ring on ${chosen}; ${view} shows "${shown.slice(0, 160)}"`);
    }
  };

  if (step === 'ready') return live();
  // An earlier suite's trusted pointer may still rest over the page, and
  // content laid out under it hovers whatever lands there, which would
  // take the ring from the item a click below aims at. A key, as a remote
  // user's last input, puts the app in key mode, which ignores hovers from
  // a pointer that did not move. Shift is mapped to no action.
  key('Shift', 16);

  if (scenario === 'phone') {
    if (step === 'leave') return undefined;
    // A TV's bundled service relays the phone's commands: this page posts
    // them as the phone page does, with the setup token the service gives
    // the TV on its loopback, and the service answers with the app's reply.
    const servicePhone = async () => {
      for (const port of options.servicePorts || []) {
        const base = `http://127.0.0.1:${String(port)}`;
        try {
          const info = await (await fetch(`${base}/info`)).json();
          const token = /[?&]token=([^&#]+)/.exec(String(info.setupUrl || ''));
          if (!token) continue;
          return {
            subscribed: () => 1,
            // A text body needs no CORS preflight, which the service does not answer.
            send: async command => (await fetch(`${base}/companion/command?token=${token[1]}`, {
              method: 'POST',
              body: JSON.stringify(command),
            })).json(),
          };
        } catch {
          // Not this port.
        }
      }
      return null;
    };
    const phone = window.__benchmarkPhone || await servicePhone();
    if (!phone) {
      throw new Error('Neither the phone remote probe nor the bundled service answered, on ports '
        + `${(options.servicePorts || []).join(', ') || 'none'}`);
    }
    const started = Date.now();
    while (!phone.subscribed()) {
      if (Date.now() - started > 30_000) throw new Error('The app never subscribed to the service events');
      await sleep(50);
    }
    const ask = async (query, answered) => {
      const asked = Date.now();
      for (;;) {
        const reply = await phone.send({ type: 'search', query });
        if (!reply || !reply.ok || !reply.results) {
          throw new Error(`The phone's search for ${query} failed: ${JSON.stringify(reply)}`);
        }
        if (answered(reply.results)) return reply.results;
        if (Date.now() - asked > 120_000) {
          throw new Error(`The phone's search for ${query} found nothing: ${JSON.stringify(reply.results)}`);
        }
        await sleep(1000);
      }
    };
    const channels = await ask('channel', results => results.channels.length > 0);
    const movies = await ask('movie', results => results.titles.some(row => row.kind === 'movie'));
    const series = await ask('series', results => results.titles.some(row => row.kind === 'series'));
    return {
      channels: channels.channels.length,
      movies: movies.titles.filter(row => row.kind === 'movie').length,
      series: series.titles.filter(row => row.kind === 'series').length,
    };
  }

  if (scenario === 'catalogs') {
    if (step === 'leave') {
      click('[data-section="live"]');
      return live();
    }
    await openCategory('movies');
    for (let index = 0; index < 40; index++) {
      key('ArrowDown', 40);
      await frame();
    }
    const movieCells = document.querySelectorAll('#view-movies .catalog-grid-cell').length;
    await openCategory('series');
    click('#view-series .catalog-tile[data-item-id="s0"]');
    await waitFor('#view-series .episode-row');
    return {
      movieCells,
      episodes: document.querySelectorAll('#view-series .episode-row').length,
    };
  }

  if (scenario === 'search') {
    if (step === 'leave') {
      // Plays a channel from the results, opens the guide from the player
      // with Red, and goes back to Live from there.
      await waitFor('#view-search .search-channel-tile');
      click('#view-search .search-channel-tile');
      await waitFor('#view-player:not(.hidden)');
      key('', 403);
      await waitFor('#view-epg:not(.hidden)');
      key('Backspace', 461);
      return live();
    }
    const waitForQuery = async (query) => {
      const started = Date.now();
      for (;;) {
        const view = document.querySelector('#view-search .search-view');
        if (view && view.dataset.searchQuery === query && view.dataset.searchPending === 'false') return;
        if (Date.now() - started > 60_000) throw new Error(`After-leave Search never answered ${query}`);
        await sleep(25);
      }
    };
    if (document.querySelector('.tab-bar-search')?.classList.contains('expanded')) {
      click('[data-section="search"]');
      await frame();
    }
    click('[data-section="search"]');
    const input = document.querySelector('.tab-bar-search-input');
    const search = async (query, selector, timeout = 60_000) => {
      input.value = query;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await waitFor('#view-search:not(.hidden)');
      await waitForQuery(query);
      await waitFor(selector, timeout);
      return document.querySelectorAll(selector).length;
    };
    // The catalogs load onto the page once the channels and programmes are
    // indexed, so the titles can take a while.
    const programs = await search('program', '#view-search .search-program-row');
    const movies = await search('movie', '#view-search [data-search-virtual="movies"] .catalog-tile', 180_000);
    const series = await search('series', '#view-search [data-search-virtual="series"] .catalog-tile', 180_000);
    const channels = await search('channel', '#view-search .search-channel-tile');
    return { channels, programs, movies, series };
  }

  if (scenario === 'guide') {
    if (step === 'leave') {
      key('Backspace', 461);
      return live();
    }
    key('', 403);
    await waitFor('#view-epg .tl-row', 60_000);
    const row = () => {
      const name = document.querySelector('#view-epg .tl-name.is-focused')?.textContent || '';
      const match = /(\d+)$/.exec(name.trim());
      return match ? Number(match[1]) : -1;
    };
    let pages = 0;
    // Channel Down pages the rows, so every channel up to the last guide one
    // is looked up on the way.
    while (row() < options.channels - 1 && pages < options.channels) {
      key('PageDown', 34);
      await frame();
      pages++;
    }
    if (row() < options.channels - 1) {
      throw new Error(`The Timeline stopped at row ${String(row())} of ${String(options.channels)}`);
    }
    return { pages, lastRow: row() };
  }
  throw new Error(`Unknown after-leave scenario ${String(scenario)}`);
}

// `io.workers` samples the app's Workers: `sampleHeap({ collect })` sums
// their heaps, after a GC in each with `collect`, and `count()` says how many
// run. `io.addPreloadScript` registers a script for every later load and
// resolves to its remover.
export async function runAfterLeaveBenchmark(options, io) {
  const scenarios = options.scenarios ?? AFTER_LEAVE_SCENARIOS;
  const guide = { ...AFTER_LEAVE_GUIDE, ...options.guide };
  const started = Date.now();
  const sample = async () => {
    await io.collectGarbage();
    await io.collectGarbage();
    const workerBytes = await io.workers.sampleHeap({ collect: true });
    return { pageBytes: await io.pageHeapBytes(), workerBytes, workers: io.workers.count() };
  };
  const waitForWorkers = async ({ minMs, maxMs }) => {
    const waitStarted = Date.now();
    for (;;) {
      const elapsed = Date.now() - waitStarted;
      if ((elapsed >= minMs && io.workers.count() === 0) || elapsed >= maxMs) return;
      await io.delay(250);
    }
  };
  const load = async () => {
    await io.reload();
    await io.evaluate(waitForPlaylistLoaded, { timeoutMs: 180_000 }, 200_000);
    await io.evaluate(waitForStartupSettled, { timeoutMs: 60_000 }, 90_000);
  };
  const measure = async (scenario, stepOptions = {}) => {
    await io.evaluate(afterLeaveStep, { scenario, step: 'ready' }, 60_000);
    await waitForWorkers({ minMs: 0, maxMs: IDLE_WAIT_MS });
    const before = await sample();
    const work = await io.evaluate(afterLeaveStep, { ...stepOptions, scenario, step: 'work' }, STEP_TIMEOUT_MS);
    const held = await sample();
    await io.evaluate(afterLeaveStep, { ...stepOptions, scenario, step: 'leave' }, 60_000);
    await waitForWorkers(SCENARIO_WAITS[scenario]);
    const after = await sample();
    const result = { ...summarizeAfterLeave({ before, held, after }), ...work };
    io.log?.(`After-leave ${scenario}: ${JSON.stringify(result)}`);
    return result;
  };

  const report = {};
  const phoneProbe = scenarios.indexOf('phone') >= 0 && options.phoneProbe !== false;
  const removeProbe = phoneProbe
    ? await io.addPreloadScript(`(${installPhoneRemoteProbe.toString()})()`)
    : null;
  try {
    if (phoneProbe) await io.evaluate(setPhoneRemoteProbe, true);
    await load();
    for (const scenario of ['phone', 'catalogs', 'search']) {
      if (scenarios.indexOf(scenario) < 0) continue;
      if (scenario === 'search') {
        await io.evaluate(staleSearchCatalogRecords, { accountId: options.accountId }, STEP_TIMEOUT_MS);
      }
      const servicePorts = scenario === 'phone' && !phoneProbe
        ? servicePortOrder(await io.evaluate(readServicePort, undefined, 10_000), options.servicePorts)
        : [];
      report[scenario] = await measure(scenario, scenario === 'phone' ? { servicePorts } : {});
    }
    if (scenarios.indexOf('guide') >= 0) {
      const saved = await io.evaluate(installAfterLeaveGuideFixture, {
        playlistKey: FIXTURE_FORMATS.playlistKey,
        epgUrl: options.epgUrl,
        ...guide,
      }, STEP_TIMEOUT_MS);
      try {
        await load();
        report.guide = {
          ...await measure('guide', { channels: guide.channels }),
          channels: guide.channels,
          programmes: guide.programmes,
          offsetMinutes: guide.offsetMinutes,
        };
      } finally {
        await io.evaluate(restoreAfterLeaveGuideFixture, saved, STEP_TIMEOUT_MS);
      }
    }
  } finally {
    if (removeProbe) {
      await io.evaluate(setPhoneRemoteProbe, false).catch(() => undefined);
      await removeProbe();
    }
  }
  return { durationMs: Date.now() - started, ...report };
}
