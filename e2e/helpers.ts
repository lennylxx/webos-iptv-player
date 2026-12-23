import './build-defines';
import { appendFileSync } from 'node:fs';
import { test as base, expect, type Locator, type Page } from '@playwright/test';
import { postTargetApis, removeApis } from '../scripts/chromium-53-simulation.mjs';
import { E2E_ENV } from '../playwright.config';
import { CONFIG } from '../src/config';
import { THEMES } from '../src/config/themes';
import { capabilitySignature, normalizeLlmConfig } from '../src/services/llm/config';

export { expect, type Page };

// The E2E wall clock. The Guide lists a day's programs by start, and aired,
// upcoming, and reminder due times all read the clock, so a test whose data
// depends on the time pins the page to NOW, noon in the UTC the browser runs
// in (playwright.config.ts), and passes at any hour on any machine. Fixtures
// and expected values may spell out times on NOW's day; no test reads the
// real clock for them.
export const NOW = new Date('2024-03-09T12:00:00Z');
export const HOUR_MS = 3_600_000;

// Holds Date.now() at a moment for a test that shows one; timers still run.
export function pinClock(page: Page, at: Date | number | string = NOW): Promise<void> {
  return page.clock.setFixedTime(at);
}

// Starts the clock at a moment and lets it run, for a test whose keys, waits,
// or retries read the time that passes, as the D-pad's held-key check does.
export function startClock(page: Page, at: Date | number | string = NOW): Promise<void> {
  return page.clock.install({ time: at });
}

// Runs the timers due in the next `ms` at once, on a clock startClock started,
// so a check that nothing more happens doesn't depend on how fast the machine is.
export async function runTimers(page: Page, ms: number): Promise<void> {
  await page.clock.runFor(ms);
  // A round trip, so requests those timers sent have reached the routes.
  await page.evaluate(() => 0);
}

// Stops a started clock where it is, so a read after runTimers can't race a
// timer. The pause lands a little ahead, as the clock runs until it is set.
export async function holdClock(page: Page): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const now = await page.evaluate(() => Date.now());
    try {
      await page.clock.pauseAt(now + 50);
      return;
    } catch (error) {
      // The running clock passed that moment before the pause reached it.
      if (attempt >= 10) throw error;
    }
  }
}

// TRANSLATION_DWELL_MS in src/components/program-translation.ts: a surface
// sends what it shows once it has shown it this long.
export const TRANSLATION_DWELL_MS = 400;

// runTimers, then waits out the AI cache lookups those timers started: a write
// on the cache store waits for every earlier lookup, so a request a lookup
// leads to has gone out by the time this returns.
export async function runAiTimers(page: Page, ms: number): Promise<void> {
  await runTimers(page, ms);
  await page.evaluate(() => new Promise<void>((resolve) => {
    const open = indexedDB.open('iptv');
    open.onerror = () => resolve();
    open.onsuccess = () => {
      const tx = open.result.transaction('llm-cache', 'readwrite');
      tx.oncomplete = tx.onabort = () => {
        open.result.close();
        setTimeout(() => requestAnimationFrame(() => resolve()), 0);
      };
    };
  }));
}

// An XMLTV programme time, in UTC.
export function xmltvTime(at: Date | number): string {
  return `${new Date(at).toISOString().replace(/[-:T]/g, '').slice(0, 14)} +0000`;
}

export { CONFIG };

export const PLAYLIST_URL = 'http://host.example.com/playlist.m3u';

export const SAMPLE_M3U = [
  '#EXTM3U url-tvg="http://epg.example.com/guide.xml"',
  '#EXTINF:-1 tvg-id="one" group-title="News",Channel One',
  'http://streams.example.com/one.m3u8',
  '#EXTINF:-1 tvg-id="two" group-title="Movies",Channel Two',
  'http://streams.example.com/two.m3u8',
].join('\n');

export const SEARCH_M3U = [
  '#EXTM3U',
  '#EXTINF:-1 group-title="News",Alpha News',
  'http://streams.example.com/1.m3u8',
  '#EXTINF:-1 group-title="News",Beta News',
  'http://streams.example.com/2.m3u8',
  '#EXTINF:-1 group-title="Entertainment",Alpha Movies',
  'http://streams.example.com/3.m3u8',
  '#EXTINF:-1 group-title="Sports",Delta Sports',
  'http://streams.example.com/4.m3u8',
].join('\n');

// A minimal segment-less *live* HLS manifest: hls.js reaches MANIFEST_PARSED and
// just polls for live segments — no fatal error, so no auto-zap to the next
// channel and the OSD keeps showing channel info.
export const LIVE_MANIFEST =
  '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n';

/**
 * The app connects to the bundled webOS LAN service at 127.0.0.1:8890 (see
 * UploadClient.reconcile). It is not running in the preview/e2e environment, so
 * chromium would spend hundreds of ms per probe waiting for the connection to be
 * refused — enough to push toast/view assertions past their 5s timeout on slower
 * runs. Aborting these requests immediately keeps every test snappy; it runs
 * automatically via the extended `test` below.
 */
export async function stubUploadService(page: Page): Promise<void> {
  await page.route('http://127.0.0.1:8890/**', (route) => route.abort());
}

/** Stand in for the bundled service and the phone setup page: the returned
 *  function queues phone setup actions and pushes the change to the app. */
export async function fakePhoneSetup(page: Page): Promise<(actions: unknown[]) => Promise<void>> {
  let pending: unknown[] = [];
  await page.route('http://127.0.0.1:9999/uploads', (route) => route.fulfill({ json: [] }));
  await page.route('http://127.0.0.1:9999/info', (route) => route.fulfill({ status: 404, body: '' }));
  await page.route('http://127.0.0.1:9999/setup-state', (route) => route.fulfill({ json: { updated: true } }));
  await page.route('http://127.0.0.1:9999/setup-actions', (route) => route.fulfill({ json: pending }));
  await page.route('http://127.0.0.1:9999/setup-actions/*', (route) => {
    pending = [];
    return route.fulfill({ json: { ok: true } });
  });
  await page.addInitScript(() => {
    type Cb = (data: unknown) => void;
    const win = window as unknown as { PalmServiceBridge?: unknown; __phonePush__?: (data: unknown) => void };
    const callbacks: Cb[] = [];
    win.__phonePush__ = (data) => callbacks.forEach((cb) => cb(data));
    class FakePalmServiceBridge {
      onservicecallback: ((message: string) => void) | null = null;
      private respond(response: unknown): void {
        setTimeout(() => this.onservicecallback?.(JSON.stringify(response)), 0);
      }
      call(uri: string): void {
        const method = uri.slice(uri.lastIndexOf('/') + 1);
        if (method === 'start') this.respond({ running: true, port: 9999 });
        else if (method === 'serviceEvents') {
          this.respond({ subscribed: true });
          callbacks.push((data) => this.onservicecallback?.(JSON.stringify(data)));
        } else this.respond({ returnValue: true });
      }
      cancel(): void {
        this.onservicecallback = null;
      }
    }
    win.PalmServiceBridge = FakePalmServiceBridge;
  });
  return async (actions) => {
    pending = actions;
    await page.evaluate(() => (window as unknown as { __phonePush__: (d: unknown) => void })
      .__phonePush__({ event: 'setup-changed' }));
  };
}

/** Serve an M3U body for the configured playlist URL (glob-matched by filename). */
export async function routePlaylist(page: Page, body = SAMPLE_M3U): Promise<void> {
  await page.route('**/playlist.m3u', (route) =>
    route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body }));
}

/** Serve the minimal live manifest for any *.m3u8 stream. */
export async function routeLiveManifest(page: Page): Promise<void> {
  await page.route('**/*.m3u8', (route) =>
    route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: LIVE_MANIFEST }));
}

export async function readUserDataStore<T>(
  page: Page,
  storeName: string,
): Promise<{ key: string; value: T }[]> {
  return page.evaluate((store) => new Promise((resolve, reject) => {
    const open = indexedDB.open('iptv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(store, 'readonly');
      const request = tx.objectStore(store).getAll();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
      tx.oncomplete = () => db.close();
    };
  }), storeName) as Promise<{ key: string; value: T }[]>;
}

/**
 * Keep VOD alive in the player by neutering the <video> element so an empty mock
 * movie/episode body can't fire `error` and auto-eject back to the catalog. The
 * player's VOD error handler (player.ts `onError`) calls the very `onBack()` the
 * Back key uses, so without this the eject races the test's own scripted
 * navigation and drops the detail screen. Must run before the page loads.
 */
export async function neuterVideo(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const P = HTMLMediaElement.prototype;
    P.load = function () { /* no-op */ };
    P.play = function () { return Promise.resolve(); };
    Object.defineProperty(P, 'src', { configurable: true, set() { /* no-op */ }, get() { return ''; } });
  });
}

/** VOD that stays up in the player: a neutered <video> that reports enough
 *  data, so neither an error nor the startup watchdog ejects it. */
export async function holdVideoReady(page: Page): Promise<void> {
  await neuterVideo(page);
  await page.addInitScript(() => {
    Object.defineProperty(HTMLMediaElement.prototype, 'readyState', { configurable: true, get: () => 4 });
  });
}

/** Records the tasks the page posts to its workers, as `workerTasks` on the
 *  window: every task posted, and how many Search tasks still await an answer,
 *  counted per worker and forgotten with a worker that is terminated. While
 *  holdSearchReplies() holds them, Search answers wait for their release. */
export async function trackWorkerTasks(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const open = new Map<Worker, Set<number>>();
    const posted: string[] = [];
    const openSearch = (): number => {
      let count = 0;
      open.forEach((ids) => { count += ids.size; });
      return count;
    };
    const hold = { on: false, queue: [] as Array<() => void> };
    const release = (): void => {
      hold.on = false;
      for (const deliver of hold.queue.splice(0)) deliver();
    };
    (window as unknown as { workerTasks: unknown }).workerTasks = {
      posted, openSearch, hold: () => { hold.on = true; }, release,
    };
    const listen = Worker.prototype.addEventListener as (this: Worker, ...args: unknown[]) => void;
    Worker.prototype.addEventListener = function (this: Worker, ...args: unknown[]): void {
      const [type, listener] = args;
      if (type !== 'message' || typeof listener !== 'function') {
        listen.apply(this, args);
        return;
      }
      const worker = this;
      const deliver = (event: MessageEvent<{ kind?: string; id?: number }>): void => {
        const { kind, id } = event.data ?? {};
        const answer = (kind === 'success' || kind === 'failure') && id !== undefined && !!open.get(worker)?.has(id);
        if (hold.on && answer) hold.queue.push(() => (listener as (event: MessageEvent) => void).call(worker, event));
        else (listener as (event: MessageEvent) => void).call(worker, event);
      };
      listen.apply(this, [type, deliver, ...args.slice(2)]);
    } as Worker['addEventListener'];
    const post = Worker.prototype.postMessage as (this: Worker, ...args: unknown[]) => void;
    const terminate = Worker.prototype.terminate;
    Worker.prototype.terminate = function (this: Worker): void {
      open.delete(this);
      terminate.call(this);
    };
    Worker.prototype.postMessage = function (this: Worker, ...args: unknown[]): void {
      let ids = open.get(this);
      if (!ids) {
        const own = new Set<number>();
        ids = own;
        open.set(this, own);
        this.addEventListener('message', (event: MessageEvent<{ kind?: string; id?: number }>) => {
          const { kind, id } = event.data ?? {};
          if ((kind === 'success' || kind === 'failure') && id !== undefined) own.delete(id);
        });
      }
      const { kind, id, task } = (args[0] ?? {}) as { kind?: string; id?: number; task?: string };
      const search = kind === 'request' && id !== undefined && !!task?.startsWith('search.');
      if (kind === 'request' && task) posted.push(task);
      if (search) ids.add(id as number);
      try {
        post.apply(this, args);
      } catch (error) {
        if (search) ids.delete(id as number);
        throw error;
      }
    } as Worker['postMessage'];
  });
}

export function holdSearchReplies(page: Page): Promise<void> {
  return page.evaluate(() => (window as unknown as { workerTasks: { hold(): void } }).workerTasks.hold());
}

export function releaseSearchReplies(page: Page): Promise<void> {
  return page.evaluate(() => (window as unknown as { workerTasks: { release(): void } }).workerTasks.release());
}

export function workerTasks(page: Page): Promise<{ posted: string[]; openSearch: number }> {
  return page.evaluate(() => {
    const tracked = (window as unknown as { workerTasks: { posted: string[]; openSearch(): number } }).workerTasks;
    return { posted: tracked.posted.slice(), openSearch: tracked.openSearch() };
  });
}

/** End the playing title with Up Next's countdown held on its first second, so
 *  the card stays up and reads the same whenever it is sampled. */
export async function endHoldingUpNext(page: Page): Promise<void> {
  await page.locator('#video-player').evaluate((video) => {
    const real = window.setInterval;
    window.setInterval = (() => 0) as unknown as typeof window.setInterval;
    try {
      video.dispatchEvent(new Event('ended'));
    } finally {
      window.setInterval = real;
    }
  });
}

export interface PlayerKeyState {
  osdBefore: boolean;
  osd: boolean;
  message: boolean;
  player: boolean;
  menu: boolean;
  paused: boolean;
  currentTime: number;
}

// Press remote keys and read the player back in the same page task, so the OSD's
// auto-hide or a stream retry can't land in between.
export async function pressAndReadPlayer(page: Page, keyCodes: number[]): Promise<PlayerKeyState> {
  return (await pressStepsAndReadPlayer(page, [keyCodes]))[0];
}

// Each step's keys and the read after them, all in one page task: a fake
// stream's retry would otherwise resume a paused element between steps.
export async function pressStepsAndReadPlayer(page: Page, steps: number[][]): Promise<PlayerKeyState[]> {
  return page.evaluate((keySteps) => {
    const shown = (id: string) => document.getElementById(id)!.getClientRects().length > 0;
    const video = document.getElementById('video-player') as HTMLVideoElement;
    return keySteps.map((codes) => {
      const osdBefore = shown('player-osd');
      for (const keyCode of codes) {
        document.dispatchEvent(new KeyboardEvent('keydown', { keyCode, bubbles: true }));
      }
      return {
        osdBefore,
        osd: shown('player-osd'),
        message: document.querySelector('#player-osd .osd-message') !== null,
        player: shown('view-player'),
        menu: document.getElementById('player-menu')!.classList.contains('visible'),
        paused: video.paused,
        currentTime: video.currentTime,
      };
    });
  }, steps);
}

export async function expectPlayerOsdFade(page: Page): Promise<void> {
  const layout = await page.locator('#player-osd').evaluate(el => {
    const { left, right, bottom } = el.getBoundingClientRect();
    const fade = getComputedStyle(el, '::before');
    return {
      edges: [left, innerWidth - right, innerHeight - bottom],
      gradient: [fade.backgroundImage, fade.getPropertyValue('-webkit-mask-image')]
        .some(value => value.includes('linear-gradient')),
    };
  });
  expect(layout).toEqual({ edges: [0, 0, 0], gradient: true });
}

export async function dismissPlayerOsd(page: Page): Promise<void> {
  await page.evaluate(() => {
    if (document.querySelector('#player-osd:not(.hidden) .osd-controls')) {
      document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 461, bubbles: true }));
    }
  });
  await expect(page.locator('#view-player')).toBeVisible();
  await expect(page.locator('#player-osd .osd-controls')).toBeHidden();
}

// KeyHandler takes the first mousemove as a seed, not a move.
export async function seedPointer(page: Page): Promise<void> {
  await page.mouse.move(960, 300);
}

/** Pre-seed one configured URL playlist so the app boots into the channel list. */
export async function seedPlaylist(page: Page, url = PLAYLIST_URL): Promise<void> {
  await page.addInitScript((u) => {
    localStorage.setItem('iptv_playlists', JSON.stringify([{ id: 'p1', name: 'Test', url: u }]));
  }, url);
}

/** Enter a section via the docked tab bar (always visible for an Xtream account).
 *  Uses a coordinate mouse press so the click carries clientX/clientY for the tab
 *  bar's coordinate hit-test. */
export async function enterTab(
  page: Page,
  section: 'live' | 'epg' | 'movies' | 'series' | 'settings' | 'search',
): Promise<void> {
  const tab = page.locator(`.tab-bar-item[data-section="${section}"]`);
  await expect(tab).toBeVisible();
  const box = await tab.boundingBox();
  if (!box) throw new Error(`tab ${section} has no bounding box`);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.up();
}

// Both channel rows have a fixed height because their lists are virtualized, so
// their two text lines overflow into the neighbouring row instead of growing it.
// Returns the row's inner height and the height its text actually needs, adding
// the secondary line first when the fixture has no EPG data for it.
export async function measureRowTextFit(
  page: Page,
  rowSelector: string,
  infoClass: string,
  secondLineClass: string,
): Promise<{ available: number; needed: number }> {
  const row = page.locator(rowSelector).first();
  await expect(row).toBeVisible();
  return row.evaluate(
    (el: HTMLElement, [info, second]) => {
      const box = el.querySelector<HTMLElement>(`.${info}`);
      if (!box) throw new Error(`row has no .${info}`);
      if (!box.querySelector(`.${second}`)) {
        const line = document.createElement('div');
        line.className = second;
        line.textContent = 'Programme';
        box.appendChild(line);
      }
      const style = getComputedStyle(el);
      const chrome = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
        + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
      return {
        available: el.getBoundingClientRect().height - chrome,
        needed: box.scrollHeight,
      };
    },
    [infoClass, secondLineClass],
  );
}

// Computed once per worker: walking the compat data per test is wasteful.
const POST_TARGET_APIS = postTargetApis();

const CLOCK_METHODS = [
  'install', 'fastForward', 'pauseAt', 'resume', 'runFor', 'setFixedTime', 'setSystemTime',
] as const;

// Init scripts run in the order they were added, and Playwright's fake clock
// (1.65+) builds itself with post-53 APIs. The first clock call therefore
// re-adds the API removal behind the clock's script, so the clock is built
// before the removal and the app still loads without those APIs.
export async function stripApisAfterClock(page: Page): Promise<void> {
  let strip = await page.addInitScript(removeApis, POST_TARGET_APIS);
  let reordered = false;
  const clock = page.clock;
  for (const name of CLOCK_METHODS) {
    const call = clock[name].bind(clock) as (...args: unknown[]) => Promise<void>;
    Object.assign(clock, {
      [name]: async (...args: unknown[]): Promise<void> => {
        if (reordered) return call(...args);
        reordered = true;
        await strip.dispose();
        try {
          await call(...args);
        } finally {
          strip = await page.addInitScript(removeApis, POST_TARGET_APIS);
        }
      },
    });
  }
}

// Every spec imports `test` from here; it auto-stubs the service probe
// before each test so no file has to repeat it.
export interface E2EOptions {
  // How many times slower the page runs, through CDP CPU throttling; set in
  // playwright.config.ts.
  cpuThrottle: number;
}

export const test = base.extend<E2EOptions>({
  cpuThrottle: [1, { option: true }],
  page: async ({ page, cpuThrottle }, use, testInfo) => {
    const workerFailures = await auditWorkers(page);
    // The simulation project strips every API Chromium 53 lacks before the app
    // loads, so unguarded use fails here instead of on a TV.
    if (testInfo.project.name === 'chromium-53-simulation') {
      await stripApisAfterClock(page);
    }
    await stubUploadService(page);
    if (cpuThrottle > 1) {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuThrottle });
    }
    const ringFailures = await auditRings(page, E2E_ENV.ringAuditFile,
      `${testInfo.project.name} › ${testInfo.titlePath.slice(1).join(' › ')}`);
    await use(page);
    let unchecked: unknown = null;
    if (!page.isClosed()) await drainRingChecks(page).catch((error: unknown) => { unchecked = error; });
    expect(workerFailures, 'unexpected app worker failure or main-thread fallback').toEqual([]);
    // FocusRing lets only the surface that owns the keys show a ring. A ring
    // already caught outranks the checks that never finished.
    expect(ringFailures, 'a key left the focus ring on the wrong surface').toEqual([]);
    if (unchecked) throw unchecked;
  },
});

// Keep failures on the runner side: a reload or a successful page fallback
// must not hide a broken worker. Cache misses and canceled loads are normal.
export async function auditWorkers(page: Page): Promise<string[]> {
  const failures: string[] = [];
  page.on('pageerror', error => {
    if (error.stack?.includes('/js/app-worker.js')) failures.push(`app-worker.js: ${error.name}`);
  });
  page.on('console', message => {
    const text = message.text();
    // Search logs an unexpected index read failure at info level before
    // posting the documents again. Missing or stale records are expected.
    if (message.type() !== 'error' && message.type() !== 'warning' && !text.includes('reason=read_failed')) return;
    const event = /^\[\w+\] .*?\bevent=([\w.]+)(?:\s|$)/.exec(text)?.[1];
    if (event === 'worker.lifecycle.failed' || event === 'search.worker.fallback.used'
      || event === 'search.worker.recovery.failed'
      || event === 'xtream.live_catalog.worker_failed' || event === 'worker.rpc.incompatible'
      || (event === 'search.worker.cache.fallback' && /\breason=read_failed(?:\s|$)/.test(text))) {
      const details = text.match(/\b(?:reason|scope|owner|api|source|stage|outcome)=[\w.-]+/g) ?? [];
      failures.push([event, ...details].join(' '));
    }
  });
  await page.addInitScript(() => {
    // RPC failures are replies, not uncaught errors. Some callers can
    // recover without logging them, including when a parser wraps the error.
    const observed = new WeakSet<Worker>();
    const post = Worker.prototype.postMessage as (this: Worker, ...args: unknown[]) => void;
    Worker.prototype.postMessage = function (this: Worker, ...args: unknown[]): void {
      if (!observed.has(this) && (args[0] as { kind?: string } | null)?.kind === 'request') {
        observed.add(this);
        this.addEventListener('message', ({ data }: MessageEvent<{ kind?: string; error?: Error }>) => {
          if (data?.kind !== 'failure' || !data.error) return;
          const error = data.error;
          const missing = /([\w.]+) is not (?:defined|a function|a constructor)/.exec(error.message);
          if (error.name === 'ReferenceError' || missing) {
            console.error('[WorkerAudit]', 'event=worker.rpc.incompatible', `api=${missing?.[1] ?? error.name}`);
          }
        });
      }
      post.apply(this, args);
    } as Worker['postMessage'];
  });
  return failures;
}

// Every key the page sees (pressed, typed, or dispatched) and every wheel
// step is checked once it has rendered: more than one visible focus ring, or
// an open prompt without the ring, fails the test. RING_AUDIT=<file> also
// records screens with no ring while the remote drives focus (some are by
// design, so those only report).
async function auditRings(page: Page, file: string | undefined, title: string): Promise<string[]> {
  const failures: string[] = [];
  await page.exposeFunction('__ringAudit', (entry: string) => {
    const report = JSON.parse(entry) as { kind: string; input: string; rings: string[] };
    if (report.kind !== 'none') failures.push(`${report.kind} after ${report.input}: ${report.rings.join(' + ')}`);
    if (file) appendFileSync(file, `${JSON.stringify({ title, ...report })}\n`);
  });
  await page.addInitScript(installRingAudit, !!file);
  return failures;
}

// Waits on the Node side, since a test may have paused the page's clock, for
// every ring check still in flight; one that never lands fails the test
// rather than passing unchecked.
async function drainRingChecks(page: Page): Promise<void> {
  const deadline = Date.now() + 3000;
  let pending = -1;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), left); });
    let state: { pending: number; error: string } | 'late';
    try {
      state = await Promise.race([late, page.evaluate(() => {
        const w = window as { __ringPending?: number; __ringAuditError?: string };
        return { pending: w.__ringPending ?? 0, error: w.__ringAuditError ?? '' };
      })]);
    } catch (error) {
      // The page closed or navigated under the read: its checks went with it.
      if (page.isClosed() || /context was destroyed|navigat|Target page, context or browser has been closed/i
        .test(String(error))) return;
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (state === 'late') break;
    if (state.error) throw new Error(state.error);
    pending = state.pending;
    if (!pending) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(pending < 0 ? 'the page never answered the focus ring audit'
    : `the focus ring audit left ${String(pending)} check(s) unfinished`);
}

// What installRingAudit leaves on `window` for specs that check rings
// between steps of their own (focus-fuzz.spec.ts).
export interface RingAuditApi {
  inspect(input: string): { kind: string | null; input: string; shown: string[]; rings: string[]; active: string };
  describe(el: Element): string;
  visible(el: Element): boolean;
}

function installRingAudit(recordNone: boolean): void {
  const w = window as unknown as {
    __ringAudit?: (entry: string) => void; __ringPending?: number; __ringAuditApi?: RingAuditApi;
    __ringAuditError?: string;
  };
  w.__ringPending = 0;
  // The page's own timers as the engine made them: this runs before any
  // clock a test installs, which would otherwise hold a check while paused.
  const native = (fn: unknown) => typeof fn === 'function'
    && Function.prototype.toString.call(fn).indexOf('[native code]') >= 0;
  if (!native(window.requestAnimationFrame) || !native(window.setTimeout)) {
    // A clock installed first would hold every check while a test pauses it.
    w.__ringAuditError = 'the focus ring audit started after a fake clock: its timers are not the engine\'s';
  }
  const frame = window.requestAnimationFrame.bind(window);
  const after = window.setTimeout.bind(window);
  const PROMPTS = '.confirmation-prompt, .catchup-resume-prompt, .reminder-prompt, '
    + '.parental-pin-prompt, .live-category-picker';
  const visible = (el: Element): boolean => {
    const box = el.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return false;
    if (box.bottom < 0 || box.right < 0 || box.top > innerHeight || box.left > innerWidth) return false;
    return getComputedStyle(el).visibility !== 'hidden';
  };
  const describe = (el: Element): string => {
    const view = el.closest('[id^="view-"], #tab-bar, .tab-bar, [id]');
    const key = el.getAttribute('data-key') ?? el.getAttribute('data-action') ?? '';
    return `${view ? `#${view.id || view.className}` : '?'} ${el.tagName.toLowerCase()}.${
      Array.from(el.classList).join('.')}${key ? `[${key}]` : ''}`;
  };
  // A press moves DOM focus to a text box before the click that acts on it
  // moves the ring: while a button is held, the caret counts as no ring.
  let pressed = false;
  const inspect = (input: string) => {
    // A focus target that hands its ring to a child (the account slot and
    // its avatar) shows one ring.
    const keyboard = document.documentElement.classList.contains('keyboard-nav');
    const owner = document.querySelector('[data-ring-owner]');
    // FocusRing's own exception: with the pointer in charge, what it hovers
    // stays lit beside the owner's ring unless the owner is modal.
    const hoverLit = (el: Element) => !keyboard && !!owner && !owner.contains(el)
      && owner.getAttribute('data-ring-owner') !== 'modal' && !!el.closest('[data-ring-hover]');
    const lit = Array.from(document.querySelectorAll('.focused')).filter(visible)
      .filter((el) => !hoverLit(el));
    const rings = lit.filter((el) => !lit.some((other) => other !== el && el.contains(other)));
    const active = document.activeElement;
    // A text box with the caret is its own ring.
    if (!pressed && active instanceof HTMLInputElement && visible(active)
        && !rings.some((el) => el.contains(active))) rings.push(active);
    const prompts = Array.from(document.querySelectorAll(PROMPTS))
      .filter((el) => !el.classList.contains('hidden') && visible(el));
    const shown = ['view-channels', 'view-player', 'player-sidebar', 'player-menu', 'subtitle-search',
      'subtitle-offset', 'view-epg', 'view-settings', 'view-parental-controls', 'view-reminders',
      'view-movies', 'view-series', 'view-search'].filter((id) => {
      const el = document.getElementById(id);
      return !!el && visible(el);
    });
    // The bare full-screen player has nothing to focus.
    const barePlayer = shown.length === 1 && shown[0] === 'view-player';
    // A parked ring on screen with none lit means the owner never took it back,
    // unless the owner was entered by the pointer and waits for a key, or is a
    // modal with no focusable hovered (the pointer moved to its chrome, scrim,
    // or outside it, so the modal hides its ring while rings behind stay parked).
    const modalLeft = !keyboard && owner?.getAttribute('data-ring-owner') === 'modal'
      && !owner.querySelector('[data-focusable]:hover, [data-hover-target]:hover');
    const parked = rings.length === 0 && !modalLeft
      && Array.from(document.querySelectorAll('.focused-parked'))
        .some((el) => visible(el) && !el.closest('[data-ring-owner="deferred"]'));
    const kind = rings.length > 1 ? 'multiple'
      // Stacked prompts: the ring belongs in whichever one is on top.
      : prompts.length && !rings.some((el) => prompts.some((p) => p.contains(el))) ? 'prompt'
        : parked ? 'parked'
          : rings.length === 0 && keyboard && !barePlayer ? 'none' : null;
    return {
      kind, input, shown,
      rings: rings.map(describe),
      active: active && active !== document.body ? describe(active) : '',
    };
  };
  w.__ringAuditApi = { inspect, describe, visible };
  const check = (input: string) => {
    w.__ringPending! += 1;
    const done = () => { w.__ringPending! -= 1; };
    frame(() => frame(() => {
      const first = inspect(input).kind;
      if (!first || (first === 'none' && !recordNone)) { done(); return; }
      // Panels slide in and out; only a screen that stays wrong counts.
      after(() => {
        const report = inspect(input);
        if (report.kind && (report.kind !== 'none' || recordNone)) w.__ringAudit?.(JSON.stringify(report));
        done();
      }, 500);
    }));
  };
  window.addEventListener('mousedown', () => { pressed = true; }, true);
  // A press that ends in no click, as a drag, is checked once it ends.
  window.addEventListener('mouseup', () => {
    pressed = false;
    check('mouseup');
  }, true);
  window.addEventListener('keydown', (e) => check(`key ${e.key || String(e.keyCode)}`), true);
  window.addEventListener('wheel', (e) => check(`wheel ${String(e.deltaY)}`), true);
  window.addEventListener('click', () => check('click'), true);
  // Prompts a timer or launch opens get checked without waiting for a key.
  let promptSet = '';
  new MutationObserver(() => {
    const set = Array.from(document.querySelectorAll(PROMPTS))
      .map((el, i) => (el.classList.contains('hidden') ? '' : `${i}:${el.className}`))
      .filter(Boolean).join('|');
    if (set !== promptSet) {
      promptSet = set;
      check(set ? 'prompt shown' : 'prompt hidden');
    }
  // Init scripts run before the parser creates <html>, so watch the document.
  }).observe(document, {
    subtree: true, childList: true, attributes: true, attributeFilter: ['class'],
  });
}

// The simulation project runs with Chromium 53's API surface. Assertions that
// merely *introspect* through a newer API (rather than exercise app behavior)
// cannot run there; the behavior they observe is covered by the `chromium`
// project.
export const isChromium53 = (): boolean => test.info().project.name === 'chromium-53-simulation';

// Live shows at once; its playlist has loaded when the progress bar ends.
export async function liveLoaded(page: Page): Promise<void> {
  await expect(page.locator('#view-channels')).toBeVisible();
  await expect(page.locator('.tab-bar-progress.active')).toHaveCount(0);
}

// Reads until two reads apart agree, so a measurement taken after an animation
// waits for the animation however slow the machine is, instead of a fixed sleep.
export async function settled<T>(read: () => Promise<T>, sampleMs = 150): Promise<T> {
  let value = await read();
  await expect.poll(async () => {
    const before = JSON.stringify(value);
    await new Promise((resolve) => setTimeout(resolve, sampleMs));
    value = await read();
    return JSON.stringify(value) === before;
  }).toBe(true);
  return value;
}

// Returns once the zero-delay timers already queued (a click's deferred select,
// a held reply's delivery) and the frame after them have run.
export async function afterQueuedTasks(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => {
    setTimeout(() => requestAnimationFrame(() => resolve()), 0);
  }));
}

// Scrolls at once, even under smooth scrolling, and returns once the app's
// scroll handler and the frame it schedules have run.
export async function scrollAndRender(scroller: Locator, top: number): Promise<void> {
  await scroller.evaluate((el, y) => new Promise<void>((resolve) => {
    const before = el.scrollTop;
    // setProperty, since the simulation deletes the style.scrollBehavior reflection.
    const behavior = el.style.getPropertyValue('scroll-behavior');
    el.style.setProperty('scroll-behavior', 'auto');
    el.addEventListener('scroll', () => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    el.scrollTop = y;
    el.style.setProperty('scroll-behavior', behavior);
    // Already there, or nothing to scroll: no scroll event will come.
    if (el.scrollTop === before) resolve();
  }), top);
}

// A selected control's fill, border, or inset ring must stand 3:1 apart from
// an unselected sibling's fill in every theme, or selection is lost at 10 feet.
// Transitions are off so each theme is read once, never mid-fade from the last.
export async function expectSelectionVisibleInEveryTheme(
  page: Page, selected: Locator, unselected: Locator,
): Promise<void> {
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
  const other = await unselected.elementHandle();
  for (const theme of THEMES) {
    await page.evaluate((id) => { document.documentElement.dataset.theme = id; }, theme.id);
    const ratio = await selected.evaluate((el, rest) => {
      // Translucent glows and tints are skipped: only solid colors are a cue.
      const parse = (text: string): number[][] => (text.match(/rgba?\([^)]*\)/g) ?? [])
        .map((c) => c.match(/[\d.]+/g)!.map(Number))
        .filter((c) => c.length < 4 || c[3] >= 1);
      const luminance = ([r, g, b]: number[]): number => [r, g, b]
        .map((v) => v / 255)
        .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
      const contrast = (a: number[], b: number[]): number => {
        const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
        return (hi + 0.05) / (lo + 0.05);
      };
      const style = getComputedStyle(el);
      const base = parse(getComputedStyle(rest as Element).backgroundColor)[0];
      const cues = [
        ...parse(style.backgroundColor),
        ...(['Top', 'Right', 'Bottom', 'Left'] as const)
          .filter((side) => parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`)) > 0)
          .flatMap((side) => parse(style.getPropertyValue(`border-${side.toLowerCase()}-color`))),
        ...parse(style.boxShadow),
      ];
      return Math.max(...cues.map((cue) => contrast(cue, base)));
    }, other);
    expect(ratio, `selection contrast in ${theme.id}`).toBeGreaterThanOrEqual(3);
  }
}

// The stored AI settings for the fake server at http://ai.test/v1, with its
// capabilities already detected so no request probes them first.
export function fakeAiConfig(overrides: Record<string, unknown> = {}): string {
  const config = normalizeLlmConfig({ enabled: true, baseUrl: 'http://ai.test/v1', model: 'm1', ...overrides });
  return JSON.stringify({ ...config, capabilities: {
    signature: capabilitySignature(config), structured: 'json_schema', effort: '',
    thinkingFields: false, maxCompletionTokens: false, maxOutputTokens: 0, checkedAt: Date.now(),
  } });
}

export interface FakeAiServer {
  // The user message of every chat request, in order.
  sent: string[];
}

// Turns AI features on against a fake OpenAI-compatible server at
// http://ai.test/v1 that answers each request with `reply(userMessage)`,
// or fails with `status` when it returns a number; a promise holds the reply.
// A string reply is sent as the message text itself, as a subtitle
// translation expects; anything else is sent as JSON.
export async function routeFakeAi(
  page: Page,
  reply: (user: string) => unknown,
): Promise<FakeAiServer> {
  await page.addInitScript((config) => {
    localStorage.setItem('iptv_llm', config);
  }, fakeAiConfig());
  const server: FakeAiServer = { sent: [] };
  await page.route('http://ai.test/v1/chat/completions', async (route) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const body = JSON.parse(route.request().postData() || '{}') as { messages: Array<{ role: string; content: string }> };
    const user = body.messages.find(m => m.role === 'user')?.content || '';
    server.sent.push(user);
    const answer = await reply(user);
    if (typeof answer === 'number') return route.fulfill({ status: answer, headers: cors, body: '{}' });
    return route.fulfill({ status: 200, headers: cors, contentType: 'application/json',
      body: JSON.stringify({ choices: [{ message: {
        content: typeof answer === 'string' ? answer : JSON.stringify(answer) } }] }) });
  });
  return server;
}

// The parsed-playlist write is deferred, so wait for it before ageing it.
export async function ageCachedPlaylist(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => new Promise<boolean>((resolve, reject) => {
    const open = indexedDB.open('iptv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('playlist-cache', 'readwrite');
      const store = tx.objectStore('playlist-cache');
      let aged = false;
      const cursor = store.openCursor();
      cursor.onsuccess = () => {
        const entry = cursor.result;
        if (!entry) return;
        const value = entry.value as { timestamp: number };
        entry.update({ ...value, timestamp: value.timestamp - 7 * 24 * 60 * 60 * 1000 });
        aged = true;
        entry.continue();
      };
      tx.oncomplete = () => {
        db.close();
        resolve(aged);
      };
      tx.onerror = () => reject(tx.error);
    };
  }))).toBe(true);
}
