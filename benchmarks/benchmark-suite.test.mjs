// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertM3USearchBenchmark,
  installSettledWorkerProbe,
  runSettledSearchBenchmark,
  waitForPlaylistLoaded,
  waitForStartupSettled,
} from './benchmark-suite.mjs';

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('waitForPlaylistLoaded', () => {
  const showRow = () => {
    document.body.insertAdjacentHTML('beforeend',
      '<div id="view-channels"><div class="channel-main"><div class="channel-item"></div></div></div>');
  };

  it('waits for the tab bar progress to end after the first row shows', async () => {
    showRow();
    document.body.insertAdjacentHTML('beforeend', '<div class="tab-bar-progress active"></div>');
    let loaded = false;
    const waiting = waitForPlaylistLoaded({ timeoutMs: 2000 }).then(() => { loaded = true; });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(loaded).toBe(false);
    document.querySelector('.tab-bar-progress').classList.remove('active');
    await waiting;
    expect(loaded).toBe(true);
  });

  it('resolves at the first row for a build without a progress bar', async () => {
    showRow();
    await expect(waitForPlaylistLoaded({ timeoutMs: 200 })).resolves.toBeUndefined();
  });

  it('does not count a hidden Live view as loaded', async () => {
    showRow();
    document.getElementById('view-channels').classList.add('hidden');
    await expect(waitForPlaylistLoaded({ timeoutMs: 100 })).rejects.toThrow('Timed out');
  });
});

describe('waitForStartupSettled', () => {
  it('waits out a long task that starts after it begins and reports it', async () => {
    const pending = [];
    vi.stubGlobal('PerformanceObserver', class {
      observe() {}
      disconnect() {}
      takeRecords() { return pending.splice(0); }
    });
    const settling = waitForStartupSettled({ quietMs: 150, timeoutMs: 2000 });
    await new Promise(resolve => setTimeout(resolve, 100));
    const at = performance.now();
    pending.push({ startTime: at, duration: 120 });
    const report = await settling;
    expect(performance.now()).toBeGreaterThanOrEqual(at + 120 + 150);
    expect(report.maxLongTaskMs).toBe(120);
    expect(report.longTaskTotalMs).toBe(120);
    vi.unstubAllGlobals();
  });
});

describe('assertM3USearchBenchmark', () => {
  const report = warm => ({
    indexBuild: { workerStarted: true, built: 2 },
    indexBuildWarm: { workerStarted: true, ...warm },
    renderedPrograms: 5,
    renderedCatalogSections: 0,
    sparseSearch: { channels: 1, programs: 1 },
  });

  it('only warns on the TV when a warm open rebuilt an unstored index', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rebuilt = report({ built: 1, storedIndexes: 1 });
    expect(() => assertM3USearchBenchmark(rebuilt)).toThrow('M3U warm Search open built 1 of 1');
    expect(() => assertM3USearchBenchmark(rebuilt, { tvQuirks: true })).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('built 1 of 1 stored indexes'));
    expect(() => assertM3USearchBenchmark(
      report({ workerStarted: false, built: 0, storedIndexes: 1 }),
      { tvQuirks: true },
    )).toThrow('warm Search open');
  });
});

describe('installSettledWorkerProbe', () => {
  it('records each app worker that failed, beside the live count', () => {
    const log = console.log;
    const error = console.error;
    const quiet = vi.fn();
    console.log = quiet;
    console.error = quiet;
    try {
      installSettledWorkerProbe();
      console.log('[AppWorker]', 'App worker created', 'event=worker.lifecycle.created', 'generation=1');
      console.error('[AppWorker]', 'App worker failed', 'event=worker.lifecycle.failed', 'reason=error', 'generation=1');
      expect(window.__benchmarkSettledWorkers.live).toBe(0);
      expect(window.__benchmarkSettledWorkers.failures).toEqual(['event=worker.lifecycle.failed reason=error generation=1']);
    } finally {
      console.log = log;
      console.error = error;
      delete window.__benchmarkSettledWorkers;
    }
  });
});

describe('runSettledSearchBenchmark', () => {
  // A stand-in for the app: Live shows the guide, Search answers each query
  // on a worker, settling the query words, and the last settled answer is
  // followed by a worker failure in the same moment its view is ready.
  function installFakeApp(options) {
    document.body.innerHTML = `
      <div id="view-channels"><div class="channel-item" data-channel-index="1"><div class="channel-now">${options.guideTitle}</div></div></div>
      <button data-section="search"></button>
      <input class="tab-bar-search-input">
      <div id="view-search"><div class="search-view" data-search-query="" data-search-pending="false"></div></div>`;
    const view = document.querySelector('.search-view');
    const workers = { live: 0, failures: [] };
    window.__benchmarkSettledWorkers = workers;
    let nextId = 1;
    let settledAnswers = 0;
    const lastSettled = 2 * (1 + options.querySamples);
    class FakeWorker {
      constructor() { this.listeners = []; }
      addEventListener(type, listener) { if (type === 'message') this.listeners.push(listener); }
      postMessage(message) {
        const { query, settled } = message.payload;
        setTimeout(() => {
          const result = {
            channels: { indices: settled ? options.expected[query] : [] },
            programmes: { indices: query === 'rareprogramneedle' ? [0] : [] },
            movies: { indices: [] },
            series: { indices: [] },
          };
          for (const listener of this.listeners) listener.call(this, { data: { kind: 'success', id: message.id, result } });
          if (settled) settledAnswers++;
          if (settled && settledAnswers === lastSettled) {
            setTimeout(() => {
              workers.failures.push('event=worker.lifecycle.failed reason=error');
              view.dataset.searchPending = 'false';
            }, 60);
          } else if (settled || !options.expected[query]) {
            view.dataset.searchPending = 'false';
          }
        }, 1);
      }
    }
    globalThis.Worker = FakeWorker;
    let worker = null;
    document.querySelector('[data-section="search"]').addEventListener('click', () => {
      worker = new FakeWorker();
      worker.addEventListener('message', () => {});
      console.log('[Search]', 'Search index ready', 'event=search.index.ready',
        `channels=${String(options.channels)}`, `programmes=${String(options.programmes)}`);
    });
    document.querySelector('.tab-bar-search-input').addEventListener('input', (event) => {
      const query = event.target.value;
      view.dataset.searchQuery = query;
      if (!query) {
        view.dataset.searchPending = 'false';
        return;
      }
      view.dataset.searchPending = 'true';
      worker.postMessage({ id: nextId++, task: 'search.query', payload: { query, settled: false } });
      if (options.expected[query]) {
        setTimeout(() => worker.postMessage({ id: nextId++, task: 'search.query', payload: { query, settled: true } }), 5);
      }
    });
  }

  it('fails on a worker that failed at startup, not on the guide wait', async () => {
    const options = {
      querySamples: 1, catalogs: false, channels: 3, programmes: 4, guideTitle: 'SettledGuideNeedle',
      expected: { shorka: [1], football: [2] },
    };
    const log = console.log;
    console.log = () => {};
    try {
      installFakeApp(options);
      document.querySelector('.channel-now').textContent = '';
      window.__benchmarkSettledWorkers.failures.push('event=worker.lifecycle.failed reason=error');
      await expect(runSettledSearchBenchmark(options)).rejects.toThrow('An app worker failed during the settled samples');
    } finally {
      console.log = log;
      delete globalThis.Worker;
      delete window.__benchmarkSettledWorkers;
    }
  });

  it('fails when a worker failed as the last sample\'s view became ready', async () => {
    const options = {
      querySamples: 1,
      catalogs: false,
      channels: 3,
      programmes: 4,
      guideTitle: 'SettledGuideNeedle',
      expected: { shorka: [1], football: [2] },
    };
    const raf = window.requestAnimationFrame;
    window.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 0);
    const log = console.log;
    console.log = () => {};
    try {
      installFakeApp(options);
      await expect(runSettledSearchBenchmark(options)).rejects.toThrow('An app worker failed during the settled samples');
    } finally {
      console.log = log;
      window.requestAnimationFrame = raf;
      delete globalThis.Worker;
      delete window.__benchmarkSettledWorkers;
    }
  });
});
