// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertM3USearchBenchmark, installSettledWorkerProbe, runSettledSearchBenchmark } from './search.ts';
import { waitForPlaylistLoaded, waitForStartupSettled } from './startup.ts';

type SettledWorkers = { live: number; failures: string[] };
const page = window as Window & { __benchmarkSettledWorkers?: SettledWorkers };

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
    document.querySelector('.tab-bar-progress')!.classList.remove('active');
    await waiting;
    expect(loaded).toBe(true);
  });

  it('resolves at the first row for a build without a progress bar', async () => {
    showRow();
    await expect(waitForPlaylistLoaded({ timeoutMs: 200 })).resolves.toBeUndefined();
  });

  it('does not count a hidden Live view as loaded', async () => {
    showRow();
    document.getElementById('view-channels')!.classList.add('hidden');
    await expect(waitForPlaylistLoaded({ timeoutMs: 100 })).rejects.toThrow('Timed out');
  });
});

describe('waitForStartupSettled', () => {
  it('waits out a long task that starts after it begins and reports it', async () => {
    const pending: Pick<PerformanceEntry, 'startTime' | 'duration'>[] = [];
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
  });
});

describe('assertM3USearchBenchmark', () => {
  const report = (warm: { built: number; storedIndexes: number; workerStarted?: boolean }) => ({
    indexBuild: { workerStarted: true, built: 2 },
    indexBuildWarm: { workerStarted: true, ...warm },
    renderedPrograms: 5,
    renderedCatalogSections: 0,
    sparseSearch: { channels: 1, programs: 1 },
  });

  it('rejects a rebuilt index on every platform instead of treating a cold start as warm', () => {
    const rebuilt = report({ built: 1, storedIndexes: 1 });
    expect(() => assertM3USearchBenchmark(rebuilt)).toThrow('M3U warm Search open built 1 of 1');
    expect(() => assertM3USearchBenchmark(
      report({ workerStarted: false, built: 0, storedIndexes: 1 }),
    )).toThrow('warm Search open');
  });
});

describe('installSettledWorkerProbe', () => {
  it('records each app worker that failed, beside the live count', () => {
    const log = console.log;
    const error = console.error;
    const quiet = vi.fn<typeof console.log>();
    console.log = quiet;
    console.error = quiet;
    try {
      installSettledWorkerProbe();
      console.log('[AppWorker]', 'App worker created', 'event=worker.lifecycle.created', 'generation=1');
      console.error('[AppWorker]', 'App worker failed', 'event=worker.lifecycle.failed', 'reason=error', 'generation=1');
      expect(page.__benchmarkSettledWorkers?.live).toBe(0);
      expect(page.__benchmarkSettledWorkers?.failures).toEqual(['event=worker.lifecycle.failed reason=error generation=1']);
    } finally {
      console.log = log;
      console.error = error;
      delete page.__benchmarkSettledWorkers;
    }
  });
});

describe('runSettledSearchBenchmark', () => {
  type SearchRequest = {
    id: number;
    task: 'search.query';
    payload: { query: string; settled: boolean };
  };
  type Listener = (event: { data: { kind: 'success'; id: number; result: unknown } }) => void;

  // A stand-in for the app: Live shows the guide, Search answers each query
  // on a worker, settling the query words, and the last settled answer is
  // followed by a worker failure in the same moment its view is ready.
  function installFakeApp(options: Parameters<typeof runSettledSearchBenchmark>[0]) {
    document.body.insertAdjacentHTML('beforeend', `
      <div id="view-channels"><div class="channel-item" data-channel-index="1"><div class="channel-now"></div></div></div>
      <button data-section="search"></button>
      <input class="tab-bar-search-input">
      <div id="view-search"><div class="search-view" data-search-query="" data-search-pending="false"></div></div>`);
    document.querySelector('.channel-now')!.textContent = options.guideTitle;
    const view = document.querySelector<HTMLElement>('.search-view')!;
    const workers: SettledWorkers = { live: 0, failures: [] };
    page.__benchmarkSettledWorkers = workers;
    const expected: Partial<Record<string, number[]>> = options.expected;
    let nextId = 1;
    let settledAnswers = 0;
    const lastSettled = 2 * (1 + options.querySamples);
    class FakeWorker {
      private readonly listeners: Listener[] = [];
      addEventListener(type: string, listener: Listener) { if (type === 'message') this.listeners.push(listener); }
      postMessage(message: SearchRequest) {
        const { query, settled } = message.payload;
        setTimeout(() => {
          const result = {
            channels: { indices: settled ? expected[query] : [] },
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
          } else if (settled || !expected[query]) {
            view.dataset.searchPending = 'false';
          }
        }, 1);
      }
    }
    vi.stubGlobal('Worker', FakeWorker);
    let worker: FakeWorker;
    document.querySelector('[data-section="search"]')!.addEventListener('click', () => {
      worker = new FakeWorker();
      worker.addEventListener('message', () => {});
      console.log('[Search]', 'Search index ready', 'event=search.index.ready',
        `channels=${String(options.channels)}`, `programmes=${String(options.programmes)}`);
    });
    const input = document.querySelector<HTMLInputElement>('.tab-bar-search-input')!;
    input.addEventListener('input', () => {
      const query = input.value;
      view.dataset.searchQuery = query;
      if (!query) {
        view.dataset.searchPending = 'false';
        return;
      }
      view.dataset.searchPending = 'true';
      worker.postMessage({ id: nextId++, task: 'search.query', payload: { query, settled: false } });
      if (expected[query]) {
        setTimeout(() => worker.postMessage({ id: nextId++, task: 'search.query', payload: { query, settled: true } }), 5);
      }
    });
    return workers;
  }

  it('fails on a worker that failed at startup, not on the guide wait', async () => {
    const options = {
      querySamples: 1, catalogs: false, channels: 3, programmes: 4, guideTitle: 'SettledGuideNeedle',
      expected: { shorka: [1], football: [2] },
    };
    const log = console.log;
    console.log = () => {};
    try {
      const workers = installFakeApp(options);
      document.querySelector('.channel-now')!.textContent = '';
      workers.failures.push('event=worker.lifecycle.failed reason=error');
      await expect(runSettledSearchBenchmark(options)).rejects.toThrow('An app worker failed during the settled samples');
    } finally {
      console.log = log;
      delete page.__benchmarkSettledWorkers;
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
    window.requestAnimationFrame = callback => window.setTimeout(() => callback(performance.now()), 0);
    const log = console.log;
    console.log = () => {};
    try {
      installFakeApp(options);
      await expect(runSettledSearchBenchmark(options)).rejects.toThrow('An app worker failed during the settled samples');
    } finally {
      console.log = log;
      window.requestAnimationFrame = raf;
      delete page.__benchmarkSettledWorkers;
    }
  });
});
