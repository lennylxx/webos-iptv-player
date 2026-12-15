import { describe, expect, it, vi } from 'vitest';
import { assertInteractiveFlow, installInteractiveProbe, readInteractiveProbeStatus } from './interactive-suite.mjs';

it('does not report a rejected postMessage as pending or discard an earlier request', () => {
  const page = {};
  page.top = page;
  vi.stubGlobal('window', page);
  vi.stubGlobal('location', { pathname: '/' });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {} });
  vi.stubGlobal('console', { ...console });
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  vi.stubGlobal('requestIdleCallback', vi.fn());
  vi.stubGlobal('PerformanceObserver', undefined);
  vi.stubGlobal('Worker', class extends EventTarget {
    postMessage(message) {
      if (message.id === 2) throw new Error('cannot clone');
    }
  });
  try {
    installInteractiveProbe({ flow: 'searchCold' });
    const worker = new page.Worker();
    worker.postMessage({ kind: 'request', id: 1, task: 'search.index' });
    expect(() => worker.postMessage({ kind: 'request', id: 2, task: 'search.query' })).toThrow('cannot clone');
    expect(readInteractiveProbeStatus().pending).toEqual(['search.index']);
  } finally {
    vi.unstubAllGlobals();
  }
});

const fixture = { m3uChannels: 10, liveEntries: 5 };
const liveReport = afterReady => ({
  live: { interactiveMs: { p50: 1 }, channels: { samples: [10, 10] }, afterReady },
});
const searchReport = ({ hits, partialCatalogs, settled }) => ({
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
    const report = channels => ({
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
