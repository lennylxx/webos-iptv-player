import { expect, it, vi } from 'vitest';
import { CategoryWindow } from './category-window';
import { createPagedDataSource } from './paged-data-source';
import { CATALOG_PAGE_SIZE as size } from './catalog-pages';

function fixture() {
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const rows = (start: number) => Array.from({ length: size }, (_, i) => start + i);
  const source = createPagedDataSource({ count: 30000, chunkSize: 4000, version: 'v1' }, size,
    async start => {
      if (start >= 10000) await slow;
      return { status: 'ok', rows: rows(start) };
    });
  const window = new CategoryWindow(Object.assign(source, { genres: [], timestamp: 1 }), rows(0), n => n);
  return { window, release };
}

it('keeps the displayed rows when a distant scrollbar jump is superseded', async () => {
  const { window, release } = fixture();
  await new Promise<void>((resolve, reject) => window.cover(528, 570, resolve, reject));
  const old = vi.fn<() => void>();
  expect(window.cover(10032, 10074, old, old)).toBe(false);
  expect(window.cover(528, 570, old, old)).toBe(true);
  release();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(window.atIndex(542)).toBe(542);
  expect(window.indexOf(item => item === 542)).toBe(542);
  expect(old).not.toHaveBeenCalled();
  window.close();
});

it('delivers a pending page to the latest range request only', async () => {
  const { window, release } = fixture();
  const old = vi.fn<() => void>(), latest = vi.fn<() => void>();
  expect(window.cover(10010, 10052, old, old)).toBe(false);
  expect(window.cover(10015, 10057, latest, old)).toBe(false);
  release();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(latest).toHaveBeenCalledOnce();
  expect(old).not.toHaveBeenCalled();
  window.close();
});
