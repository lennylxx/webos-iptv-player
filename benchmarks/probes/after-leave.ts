import { type AfterLeaveScenario } from '../suites/after-leave.ts';


interface PhoneBridge {
  onservicecallback: ((message: string) => void) | null;
  call(uri: string, payload: string): void;
  cancel(): void;
}

type PhoneCommand = { type: 'search'; query: string };
type PhoneResults = { channels: unknown[]; titles: { kind: string }[] };
type PhoneReply = { ok: boolean; results?: PhoneResults };

interface PhoneProbe {
  subscribed(): number;
  send(command: PhoneCommand, timeoutMs?: number): Promise<PhoneReply>;
}

declare global {
  interface Window {
    PalmServiceBridge?: new () => PhoneBridge;
    __benchmarkPhone?: PhoneProbe;
    __benchmarkEndLingerWatch?: (fire: boolean) => boolean;
  }
}

// Scope the hook to the phone queries. The real timeout stays armed through
// the held sample; only the still-pending CompanionSearch.use callback can
// be advanced, never a request deadline of the same length.
export function watchPhoneLinger(lingerMs: number) {
  const page: Window = window;
  const schedule = page.setTimeout;
  const cancel = page.clearTimeout;
  const cancelInterval = page.clearInterval;
  const pending = new Map<number, () => void>();
  page.setTimeout = function (callback, delay) {
    if (delay !== lingerMs || typeof callback !== 'function' || arguments.length !== 2
        || !/^\(\)=>\{this\.lingerTimer=null(?:,this\.users\|\||;if\(!this\.users\))this\.close\(\);?\}$/
          .test(Function.prototype.toString.call(callback).replace(/\s/g, ''))) {
      return schedule.apply(window, arguments as unknown as Parameters<typeof schedule>);
    }
    const run = () => {
      pending.delete(id);
      callback();
    };
    const id = schedule.call(window, run, delay);
    pending.set(id, run);
    return id;
  };
  page.clearTimeout = function (id) {
    if (id !== undefined) pending.delete(id);
    cancel.call(window, id);
  };
  page.clearInterval = function (id) {
    if (id !== undefined) pending.delete(id);
    cancelInterval.call(window, id);
  };
  window.__benchmarkEndLingerWatch = fire => {
    page.setTimeout = schedule;
    page.clearTimeout = cancel;
    page.clearInterval = cancelInterval;
    delete window.__benchmarkEndLingerWatch;
    if (!fire || pending.size !== 1) return false;
    const [id, run] = pending.entries().next().value!;
    cancel.call(window, id);
    run();
    return true;
  };
}

export function endPhoneLingerWatch(fire: boolean) {
  return window.__benchmarkEndLingerWatch ? window.__benchmarkEndLingerWatch(fire) : false;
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
  const subscribers: PhoneBridge[] = [];
  const queue: { id: number; command: PhoneCommand }[] = [];
  const waiting = new Map<number, (reply: PhoneReply) => void>();
  let nextId = 1;
  function Bridge(this: PhoneBridge) {
    this.onservicecallback = null;
  }
  Bridge.prototype.call = function (this: PhoneBridge, uri: string) {
    const method = uri.slice(uri.lastIndexOf('/') + 1);
    if (uri.indexOf(service) >= 0 && method === 'serviceEvents') subscribers.push(this);
    const response = method === 'start' ? { returnValue: true, running: true, port: fakePort }
      : method === 'serviceEvents' ? { returnValue: true, subscribed: true }
        : { returnValue: false, errorText: `unmocked method: ${method}` };
    setTimeout(() => { if (this.onservicecallback) this.onservicecallback(JSON.stringify(response)); }, 0);
  };
  Bridge.prototype.cancel = function (this: PhoneBridge) {
    const index = subscribers.indexOf(this);
    if (index >= 0) subscribers.splice(index, 1);
    this.onservicecallback = null;
  };
  window.PalmServiceBridge = Bridge as unknown as new () => PhoneBridge;

  const json = (body: unknown) => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  const realFetch = window.fetch;
  window.fetch = function (input, init) {
    let url = null;
    try {
      url = new URL(typeof input === 'string' ? input : (input as Request).url, location.href);
    } catch {
      url = null;
    }
    if (url && url.hostname === '127.0.0.1' && url.port === String(fakePort)) {
      const method = String((init && init.method) || (typeof input === 'object' && 'method' in input && input.method) || 'GET')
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
          if (answer) answer(JSON.parse(String(init!.body)));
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
    return realFetch.apply(this, arguments as unknown as Parameters<typeof realFetch>);
  };

  window.__benchmarkPhone = {
    subscribed: () => subscribers.length,
    send(command, timeoutMs = 60_000) {
      const id = nextId++;
      queue.push({ id, command });
      return new Promise<PhoneReply>((resolve, reject) => {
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
export function readServicePort(): Promise<number | null> {
  return new Promise((resolve) => {
    if (typeof window.PalmServiceBridge !== 'function') {
      resolve(null);
      return;
    }
    const bridge = new window.PalmServiceBridge();
    const done = (port: number | null) => {
      clearTimeout(timer);
      bridge.onservicecallback = null;
      resolve(port);
    };
    const timer = setTimeout(() => done(null), 5000);
    bridge.onservicecallback = (message) => {
      let port = null;
      try {
        const reply: { running?: boolean; port?: number } = JSON.parse(message);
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
export function servicePortOrder(held: number | null, usual: number[] = []) {
  const ports = typeof held === 'number' ? [held] : [];
  for (const port of usual) if (ports.indexOf(port) < 0) ports.push(port);
  return ports;
}

export function setPhoneRemoteProbe(on: boolean): void {
  if (on) sessionStorage.setItem('benchmark-phone-probe', '1');
  else sessionStorage.removeItem('benchmark-phone-probe');
}

// One step of a scenario: 'ready' waits for Live, 'work' does the scenario's
// work and stays in its view, and 'leave' goes back to Live as a user does.
export async function afterLeaveStep(options: {
  scenario: AfterLeaveScenario;
  step: 'ready' | 'work' | 'leave';
  channels?: number;
  servicePorts?: number[];
}): Promise<Record<string, number> | undefined> {
  const { scenario, step } = options;
  const sleep = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds));
  const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  const shown = (selector: string) => {
    const element = document.querySelector(selector);
    return element && !element.classList.contains('hidden') ? element : null;
  };
  const waitFor = async (selector: string, timeout = 30_000) => {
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
  const key = (name: string, code: number) => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: name, keyCode: code, bubbles: true }));
  };
  const click = (selector: string) => {
    const target = document.querySelector(selector);
    if (!target) throw new Error(`After-leave ${scenario} ${step}: missing ${selector}`);
    const rect = target.getBoundingClientRect();
    target.dispatchEvent(new MouseEvent('click', {
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      bubbles: true,
    }));
  };
  const live = async (): Promise<undefined> => {
    await waitFor('#view-channels:not(.hidden)');
    await frame();
    await frame();
    return undefined;
  };
  // Browse is open once its rails have settled; the populated category is
  // reached through All Categories, as the catalog suites do.
  const openCategory = async (view: string) => {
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
      const ring = document.querySelector<HTMLElement>(`#view-${view} .focused`);
      const chosen = ring ? ring.dataset.sidebarKey || ring.dataset.key || ring.className : 'none';
      const shown = (document.querySelector(`#view-${view}`)?.textContent || '').replace(/\s+/g, ' ').trim();
      throw new Error(`${(error as Error).message}; ring on ${chosen}; ${view} shows "${shown.slice(0, 160)}"`);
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
    const servicePhone = async (): Promise<PhoneProbe | null> => {
      for (const port of options.servicePorts || []) {
        const base = `http://127.0.0.1:${String(port)}`;
        try {
          const info: { setupUrl?: string } = await (await fetch(`${base}/info`)).json();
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
    const ask = async (query: string, answered: (results: PhoneResults) => boolean) => {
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
    const waitForQuery = async (query: string) => {
      const started = Date.now();
      for (;;) {
        const view = document.querySelector<HTMLElement>('#view-search .search-view');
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
    const input = document.querySelector<HTMLInputElement>('.tab-bar-search-input')!;
    const search = async (query: string, selector: string, timeout = 60_000) => {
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
    while (row() < options.channels! - 1 && pages < options.channels!) {
      key('PageDown', 34);
      await frame();
      pages++;
    }
    if (row() < options.channels! - 1) {
      throw new Error(`The Timeline stopped at row ${String(row())} of ${String(options.channels)}`);
    }
    return { pages, lastRow: row() };
  }
  throw new Error(`Unknown after-leave scenario ${String(scenario)}`);
}
