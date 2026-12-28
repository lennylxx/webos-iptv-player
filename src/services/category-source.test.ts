// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import type { PlaylistEntry, VodItem } from '../types';
import { CategorySource, movieCategory, type CategoryOptions } from './category-source';
import { createPagedDataSource } from './paged-data-source';
import { CATALOG_PAGE_SIZE, openMovieCategory } from './catalog-pages';
import { CATEGORY_PAGE_THRESHOLD, CATALOG_CHUNK_SIZE } from './catalog-chunks';
import { clearCachedCatalog, setCachedCatalog } from './idb-cache';
import * as xtream from './xtream-client';
import { CONFIG } from '../config';

const account: PlaylistEntry = {
  id: 'x1', name: 'Account', source: 'xtream', url: 'http://host', xtream: { username: 'u', password: 'p' },
};
const options: CategoryOptions = { sort: { by: 'default', direction: 'asc' }, hidden: new Set(), watched: new Set() };
const grid = { query: '', genre: '', show: 'all' } as const;
const count = CATEGORY_PAGE_THRESHOLD + 1;
const row = (i: number): VodItem => ({
  accountId: account.id, categoryId: '1', streamId: String(i), name: i === count - 1 ? 'Last' : `Title ${i}`,
  rating: '', poster: '', containerExtension: 'mp4',
});

afterEach(async () => {
  vi.restoreAllMocks();
  await clearCachedCatalog();
});

function fixture() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const load = vi.fn(async () => {
    await pending;
    return Array.from({ length: count }, (_, index) => row(index));
  });
  const pages = createPagedDataSource({ version: 'v1', count, chunkSize: CATALOG_CHUNK_SIZE }, CATALOG_PAGE_SIZE,
    async (start, length) => ({ status: 'ok', rows: Array.from({ length }, (_, index) => row(start + index)) }));
  const open = async () => Object.assign(pages, { genres: [], timestamp: Date.now() });
  const source = new CategorySource(account, '1', 'vod', load, open, options);
  const changed = vi.fn<NonNullable<typeof source.onChange>>();
  source.onChange = changed;
  return { source, changed, release, load };
}

it('does not expand inactive categories when a title is hidden elsewhere', async () => {
  const inactive = Array.from({ length: 8 }, fixture);
  const hidden = new Set(['other']);
  await Promise.all(inactive.map(({ source }) => source.initialize(new AbortController().signal)));
  try {
    for (const { source } of inactive) source.configure({ ...options, hidden }, 'whenVisible');
    expect(inactive.filter(({ load }) => load.mock.calls.length).length).toBe(0);
  } finally {
    for (const { source, release } of inactive) { source.close(); release(); }
  }
});

it('takes every page from the same write when a download is replaced in the same millisecond', async () => {
  const load = async () => {
    const first = Array.from({ length: count }, (_, i) => row(i));
    const key = 'x1|vod_streams|1';
    const timestamp = (await setCachedCatalog(key, first))!;
    const next = first.map(item => ({ ...item, name: `New ${item.name}` }));
    await setCachedCatalog(key, next, null, undefined, undefined, { timestamp });
    return first;
  };
  const source = new CategorySource(account, '1', 'vod', load, openMovieCategory, options);
  const changed = vi.fn<NonNullable<typeof source.onChange>>();
  source.onChange = changed;
  await source.initialize(new AbortController().signal);
  expect(source.ensureRange(100, 110)).toBe(false);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith('range'));
  expect([source.itemAt(0)?.name, source.itemAt(100)?.name]).toEqual(['New Title 0', 'New Title 100']);
  source.close();
});

it('keeps only a rail summary with hidden titles and restores the complete grid on demand', async () => {
  await setCachedCatalog('x1|vod_streams|1', Array.from({ length: count }, (_, i) => row(i)));
  const marked = { ...options, hidden: new Set(['0', String(count - 1)]) };
  const source = movieCategory(account, '1', marked);
  const changed = vi.fn<NonNullable<typeof source.onChange>>();
  source.onChange = changed;
  await source.initialize(new AbortController().signal);
  expect(source.total).toBe(count - 2);
  expect(source.hasHidden).toBe(true);
  expect(source.rail[0].streamId).toBe('1');
  expect(source.find('1')?.name).toBe('Title 1');
  expect(source.find('500')?.name).toBeUndefined();
  source.configure({ ...marked, filter: grid });
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith('list'));
  expect(source.itemAt(499)?.streamId).toBe('500');
  source.leaveGrid();
  expect(source.find('500')?.name).toBeUndefined();
  expect(source.total).toBe(count - 2);
  source.close();
});

it('serves expired pages during a failed refresh and repages after an offline search', async () => {
  const rows = Array.from({ length: count }, (_, i) => row(i));
  await setCachedCatalog('x1|vod_streams|1', rows, null, undefined, undefined, {
    timestamp: Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1000,
  });
  const client = xtream.createXtreamClient({ baseUrl: account.url, username: 'u', password: 'p' }, account.id);
  const fetch = vi.spyOn(client, 'getVodStreams').mockRejectedValue(new Error('offline'));
  vi.spyOn(xtream, 'createXtreamClient').mockReturnValue(client);
  const all = vi.spyOn(IDBObjectStore.prototype, 'getAll');
  const source = movieCategory(account, '1', { ...options, filter: grid });
  const changed = vi.fn<NonNullable<typeof source.onChange>>();
  source.onChange = changed;
  await source.initialize(new AbortController().signal);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  expect(all).not.toHaveBeenCalled();
  expect(source.count).toBe(count);
  source.configure({ ...options, filter: { ...grid, query: 'Last' } });
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  expect(source.itemAt(0)?.name).toBe('Last');
  source.configure({ ...options, filter: grid });
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
  expect(source.count).toBe(count);
  expect(source.itemAt(0)?.name).toBe('Title 0');
  expect(source.itemAt(500)?.name).toBeUndefined();
  expect(all).toHaveBeenCalledOnce();
  source.close();
});

it('publishes only the latest filter when several edits share one full read', async () => {
  const { source, changed, release, load } = fixture();
  await source.initialize(new AbortController().signal);
  for (const query of ['Title', 'Last']) {
    source.configure({ ...options, filter: { query, genre: '', show: 'all' } });
  }
  expect(source.loading).toBe(true);
  expect(source.count).toBe(0);
  release();
  await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith('list'));
  expect(load).toHaveBeenCalledOnce();
  expect(source.count).toBe(1);
  expect(source.itemAt(0)?.name).toBe('Last');
  expect(source.rail[0].name).toBe('Title 0');
  source.close();
});

it('does not deliver a sort result after the category has closed', async () => {
  const { source, changed, release } = fixture();
  await source.initialize(new AbortController().signal);
  source.configure({ ...options, sort: { by: 'name', direction: 'asc' } });
  source.close();
  release();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(changed).not.toHaveBeenCalled();
  expect(source.count).toBe(0);
  expect(source.itemAt(0)).toBeUndefined();
});

it('drops a cached inactive category during playback but can still reopen the last row', async () => {
  const rows = Array.from({ length: 6000 }, (_, i) => row(i));
  await setCachedCatalog('x1|vod_streams|1', rows, null);
  const source = movieCategory(account, '1', options);
  await source.initialize(new AbortController().signal);
  expect(source.itemAt(5999)?.streamId).toBe('5999');
  source.suspendForPlayback();
  expect(source.total).toBe(6000);
  expect(source.itemAt(5999)).toBeUndefined();
  expect(source.find('0')?.streamId).toBe('0');
  source.configure({ ...options, filter: grid });
  await vi.waitFor(() => expect(source.itemAt(5999)?.streamId).toBe('5999'));
  source.close();
});
