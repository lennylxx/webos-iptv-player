import { describe, expect, it, vi } from 'vitest';
import { PageNavigator } from './page-navigator';
import { createPagedDataSource, PageBlockCache, type PageResult } from './paged-data-source';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function source(version = 'v1') {
  const read = vi.fn(async (
    start: number, count: number, _cancelled: () => boolean, _prefetch: boolean,
  ): Promise<PageResult<number>> => ({
    status: 'ok', rows: Array.from({ length: count }, (_, i) => start + i),
  }));
  const pages = createPagedDataSource({ version, count: 43, chunkSize: 10 }, 5, read);
  return { pages, read };
}

describe('page navigation', () => {
  it('keeps a reentrant jump queued when the legacy signal dispatches a removed listener', async () => {
    vi.resetModules();
    vi.stubGlobal('self', globalThis);
    vi.stubGlobal('AbortController', undefined);
    vi.stubGlobal('fetch', globalThis.fetch);
    const slow = gate();
    try {
      await import('../polyfills');
      const nav = new PageNavigator();
      const { pages, read } = source();
      read.mockImplementationOnce(async () => {
        await slow.wait;
        return { status: 'ok', rows: [0] };
      });
      const controller = new AbortController();
      let replacement: Promise<PageResult<number>> | undefined;
      controller.signal.addEventListener('abort', () => {
        replacement = nav.read(pages, 12, 1);
      });
      const first = nav.read(pages, 0, 1, controller.signal);
      controller.abort();
      expect(await first).toEqual({ status: 'cancelled' });
      slow.release();
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      expect(await replacement).toEqual({ status: 'ok', rows: [12] });
    } finally {
      slow.release();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it('does not overwrite a newer jump started by the underlying reader during abort', async () => {
    const nav = new PageNavigator();
    const { pages, read } = source();
    const slow = gate();
    read.mockImplementationOnce(async () => {
      await slow.wait;
      return { status: 'ok', rows: [0] };
    });
    const range = vi.spyOn(pages, 'readRange');
    const first = nav.read(pages, 0, 1);
    let latest: Promise<PageResult<number>> | undefined;
    range.mock.calls[0][2]!.addEventListener('abort', () => {
      latest = nav.read(pages, 12, 1);
    });
    const middle = nav.read(pages, 5, 1);
    slow.release();
    expect(await first).toEqual({ status: 'cancelled' });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(read.mock.calls[1][0]).toBe(12);
    expect(await middle).toEqual({ status: 'cancelled' });
    expect(await latest).toEqual({ status: 'ok', rows: [12] });
  });

  it('releases queued holds on close before the foreground lane drains', async () => {
    const nav = new PageNavigator();
    const slow = gate();
    const { pages, read } = source();
    read.mockImplementationOnce(async () => {
      await slow.wait;
      return { status: 'ok', rows: [0] };
    });
    const cache = new PageBlockCache<unknown>(3, 100);
    const queued = createPagedDataSource({ version: 'v2', count: 20, chunkSize: 10 }, 5, read, cache);
    const original = cache.acquire('v2', 0, async () => 'old');
    const first = nav.read(pages, 0, 1);
    const second = nav.read(queued, 1, 1);
    original.release?.();
    queued.close();
    const fresh = cache.acquire('v2', 0, async () => 'fresh');
    try {
      expect(await fresh.result).toBe('fresh');
    } finally {
      slow.release();
      expect(await first).toEqual({ status: 'cancelled' });
      expect(await second).toEqual({ status: 'cancelled' });
    }
    const other = cache.acquire('v2', 0, async () => 'duplicate');
    expect(await other.result).toBe('fresh');
    other.release?.();
    fresh.release?.();
  });

  it('runs only the latest queued jump and keeps unrelated readers independent', async () => {
    const nav = new PageNavigator();
    const { pages, read } = source();
    const slow = gate();
    read.mockImplementationOnce(async () => {
      await slow.wait;
      return { status: 'ok', rows: [0] };
    });
    const first = nav.read(pages, 0, 1);
    const skipped = nav.read(pages, 10, 1);
    const last = nav.read(pages, 20, 1);
    expect(await first).toEqual({ status: 'cancelled' });
    expect(await skipped).toEqual({ status: 'cancelled' });
    expect(read).toHaveBeenCalledTimes(1);
    expect(await pages.readRange(5, 1)).toEqual({ status: 'ok', rows: [5] });
    slow.release();
    expect(await last).toEqual({ status: 'ok', rows: [20] });
    expect(read.mock.calls.map(([start]) => start)).toEqual([0, 5, 20]);
  });

  it('looks ahead one page in either direction without reading beyond the ends', async () => {
    const nav = new PageNavigator();
    const { pages, read } = source();
    for (const start of [0, 4, 7, 13, 10, 0, 40, 43]) await nav.read(pages, start, 3);
    expect(read.mock.calls.filter(([, , , speculative]) => speculative).map(([start]) => start)).toEqual([10, 9]);
  });

  it('does not stall foreground reads or accumulate prefetches when the source changes', async () => {
    const nav = new PageNavigator();
    const a = source();
    const b = source('v2');
    const slow = gate();
    const started = gate();
    const prefetch = vi.spyOn(a.pages, 'prefetch').mockImplementation(async () => slow.wait);
    const next = vi.spyOn(b.pages, 'prefetch').mockImplementation(async () => started.release());
    await nav.read(a.pages, 8, 2);
    expect(prefetch).toHaveBeenCalledOnce();
    expect(await nav.read(a.pages, 18, 2)).toEqual({ status: 'ok', rows: [18, 19] });
    expect(prefetch.mock.calls[0][1]?.aborted).toBe(true);
    expect(await nav.read(b.pages, 8, 2)).toEqual({ status: 'ok', rows: [8, 9] });
    expect(next).not.toHaveBeenCalled();
    slow.release();
    await started.wait;
    expect(next).toHaveBeenCalledWith(10, expect.anything());
    expect(prefetch).toHaveBeenCalledOnce();
  });

  it('drops queued and active work on abort or cancellation', async () => {
    const nav = new PageNavigator();
    const { pages, read } = source();
    const slow = gate();
    read.mockImplementationOnce(async () => {
      await slow.wait;
      throw new Error('late failure');
    });
    const abort = new AbortController();
    const first = nav.read(pages, 1, 1);
    const second = nav.read(pages, 2, 1, abort.signal);
    abort.abort();
    expect(await second).toEqual({ status: 'cancelled' });
    expect(await first).toEqual({ status: 'cancelled' });
    const third = nav.read(pages, 3, 1);
    nav.cancel();
    expect(await third).toEqual({ status: 'cancelled' });
    slow.release();
    expect(await nav.read(pages, 4, 1)).toEqual({ status: 'ok', rows: [4] });
    expect(read.mock.calls.map(([start]) => start)).toEqual([1, 4]);
  });

  it('reports a speculative failure without losing the page and propagates foreground failures', async () => {
    const nav = new PageNavigator();
    const { pages, read } = source();
    const failure = new Error('read failed');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      vi.spyOn(pages, 'prefetch').mockRejectedValueOnce(failure);
      expect(await nav.read(pages, 9, 1)).toEqual({ status: 'ok', rows: [9] });
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[PageNavigator]', 'Page prefetch failed', failure));
      read.mockRejectedValueOnce(failure);
      await expect(nav.read(pages, 10, 1)).rejects.toBe(failure);
      expect(await nav.read(pages, 11, 1)).toEqual({ status: 'ok', rows: [11] });
    } finally {
      warn.mockRestore();
    }
  });
});
