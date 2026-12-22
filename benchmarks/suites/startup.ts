import { pageProbe, pageTools } from '../probes/page-tools.ts';
import type { ColdLoadFixtureOptions, StartupHoverBenchmark } from '../shared/types.ts';

declare global {
  interface Window {
    __IPTV_POINTER_EVENTS__: { name: string; trusted: boolean }[];
  }
}

export function buildM3UFixture(scale: number) {
  const lines = ['#EXTM3U'];
  for (let index = 0; index < scale; index++) {
    lines.push(
      `#EXTINF:-1 tvg-id="ch${String(index)}" group-title="Group ${String(index % 100)}",Channel ${String(index)}`,
      `http://host/${String(index)}`,
    );
  }
  return lines.join('\n');
}

export function installColdLoadFixture(options: ColdLoadFixtureOptions) {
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
export async function waitForPlaylistLoaded(options: { timeoutMs?: number } = {}) {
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
export async function waitForStartupSettled(options: { quietMs?: number; timeoutMs?: number } = {}) {
  const quietMs = options.quietMs ?? 1000;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const started = performance.now();
  const tasks: PerformanceEntry[] = [];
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
  const round = (value: number) => Math.round(value * 10) / 10;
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

export function assertStartupHoverBenchmark(report: StartupHoverBenchmark) {
  // The TV paints a hovered row at the next reconcile frame, not synchronously.
  if (!report.focusedAtFrame) {
    throw new Error('Startup hover did not focus the channel row before its next frame');
  }
  if (!Number.isFinite(report.hoverFrameMs) || report.hoverFrameMs < 0) {
    throw new Error(`Invalid startup hover frame time: ${String(report.hoverFrameMs)}`);
  }
}

export const preparePointerBenchmark = pageProbe(pageTools, async function preparePointerBenchmark(
  { waitFor, clickCenter }) {
  const live = document.querySelector('[data-section="live"]');
  if (!live) throw new Error('Missing Live section for pointer benchmark');
  clickCenter(live);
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
});

export const inspectPointerBenchmark = pageProbe(pageTools, async function inspectPointerBenchmark(
  { settle }) {
  await settle();
  const totalSize = parseFloat(
    document.querySelector<HTMLElement>('.channel-list-spacer')?.style.height || '0',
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
});

export function assertPointerBenchmark(report: Awaited<ReturnType<typeof inspectPointerBenchmark>>, scale: number) {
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

export function assertColdLoadBenchmark(report: { readyMs: number; rendered: number; channels: number }, scale: number) {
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
