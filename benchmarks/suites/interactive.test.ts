import { describe, expect, it, vi } from 'vitest';
import { assertInteractiveFlow } from './interactive.ts';
import { installIdbLatency, installInteractiveProbe, readInteractiveProbeStatus } from '../probes/interactive.ts';
import { startInteractiveBenchmarkServer } from '../fixtures/server.ts';

it('changes just one title for the changed-guide refresh, keeping every time slot', async () => {
  const server = await startInteractiveBenchmarkServer({
    liveEntries: 2, movies: 2, series: 2, categories: 1, m3uChannels: 1, epgProgrammes: 2,
  });
  try {
    const guide = async () => (await fetch(`${server.origin}/xmltv.php`)).text();
    const original = await guide();
    expect(await guide()).toBe(original);
    server.changeGuideTitle();
    const changed = await guide();
    expect(changed).not.toBe(original);
    expect(changed.replace('Updated 0-0', 'Program 0-0')).toBe(original);
  } finally {
    await server.close();
  }
});

it('delays the read transaction without moving a chained request outside its active callback', () => {
  class Request extends EventTarget {
    transaction?: Transaction;
    set onsuccess(listener: EventListener) { super.addEventListener('success', listener); }
  }
  class Transaction extends EventTarget {
    mode = 'readonly';
    set oncomplete(listener: EventListener) { super.addEventListener('complete', listener); }
  }
  vi.stubGlobal('window', {});
  vi.stubGlobal('IDBRequest', Request);
  vi.stubGlobal('IDBTransaction', Transaction);
  vi.stubGlobal('IDBObjectStore', class {});
  vi.useFakeTimers();
  try {
    installIdbLatency({ idbReadMs: 5, idbCommitMs: 0, cpuRate: 1, fsyncMs: 0 });
    const tx = new Transaction();
    const entry = new Request();
    entry.transaction = tx;
    const events: string[] = [];
    entry.onsuccess = () => events.push('read header');
    tx.oncomplete = () => events.push('done');
    entry.dispatchEvent(new Event('success'));
    tx.dispatchEvent(new Event('complete'));
    expect(events).toEqual(['read header']);
    vi.advanceTimersByTime(5);
    expect(events).toEqual(['read header', 'done']);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('does not report a rejected postMessage as pending or discard an earlier request', () => {
  class MockWorker extends EventTarget {
    postMessage(message: { kind: string; id: number; task: string }) {
      if (message.id === 2) throw new Error('cannot clone');
    }
  }
  const page = { get top() { return this; }, Worker: MockWorker };
  vi.stubGlobal('window', page);
  vi.stubGlobal('location', { pathname: '/' });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {} });
  vi.stubGlobal('console', { ...console });
  vi.stubGlobal('requestAnimationFrame', vi.fn<typeof requestAnimationFrame>());
  vi.stubGlobal('requestIdleCallback', vi.fn<typeof requestIdleCallback>());
  vi.stubGlobal('PerformanceObserver', undefined);
  vi.stubGlobal('Worker', MockWorker);
  try {
    installInteractiveProbe({
      flow: 'searchCold', needle: 'needle', watchTimeoutMs: 500, keyIntervalMs: 10,
      quietMs: 10, quietMaxBusyMs: 5, minSettleMs: 10, settleTimeoutMs: 500,
    });
    const worker = new page.Worker();
    worker.postMessage({ kind: 'request', id: 1, task: 'search.index' });
    expect(() => worker.postMessage({ kind: 'request', id: 2, task: 'search.query' })).toThrow('cannot clone');
    expect(readInteractiveProbeStatus()?.pending).toEqual(['search.index']);
  } finally {
    vi.unstubAllGlobals();
  }
});

const fixture = { m3uChannels: 10, liveEntries: 5 };
type LiveReport = Parameters<typeof assertInteractiveFlow>[1]['live'];
const liveReport = (afterReady: LiveReport['afterReady']) => ({
  live: { interactiveMs: { p50: 1 }, channels: { samples: [10, 10] }, afterReady },
});
const searchReport = ({ hits, partialCatalogs, settled }: {
  hits: number[]; partialCatalogs: number[]; settled?: boolean[];
}) => ({
  live: { interactiveMs: { p50: 1 }, channels: { samples: [5, 5] } },
  search: {
    firstCandidateMs: { p50: 1 },
    settled,
    partialCatalogs: { samples: partialCatalogs },
    hits: {
      channels: { samples: [1, 1] },
      movies: { samples: hits },
      series: { samples: hits },
    },
  },
});

describe('assertInteractiveFlow', () => {
  it('fails a run whose background work never went quiet', () => {
    expect(() => assertInteractiveFlow('m3u', liveReport({ keys: { min: 5 }, settled: [true, false] }), fixture))
      .toThrow('m3u never went quiet');
    expect(() => assertInteractiveFlow('searchSteady', searchReport({
      hits: [1, 1], partialCatalogs: [0, 0], settled: [false, true],
    }), fixture)).toThrow('searchSteady never went quiet');
  });

  it('checks the channel count only of runs that report one', () => {
    const report = (channels: LiveReport['channels']) => ({
      live: {
        interactiveMs: { p50: 1 },
        channels,
        afterReady: { keys: { min: 5 }, settled: [true, true] },
      },
    });
    expect(() => assertInteractiveFlow('m3u', report({ samples: [10, null] }), fixture)).not.toThrow();
    expect(() => assertInteractiveFlow('m3u', report([null, null]), fixture)).not.toThrow();
    expect(() => assertInteractiveFlow('m3u', report({ samples: [null, 7] }), fixture))
      .toThrow('m3u showed 7 of 10 channels');
  });

  it('requires movie and series needles only from complete catalogs', () => {
    expect(() => assertInteractiveFlow('searchCold', searchReport({
      hits: [0, 1], partialCatalogs: [2, 0],
    }), fixture)).not.toThrow();
    expect(() => assertInteractiveFlow('searchCold', searchReport({
      hits: [1, 0], partialCatalogs: [2, 0],
    }), fixture)).toThrow('searchCold found no movies needle');
  });
});
