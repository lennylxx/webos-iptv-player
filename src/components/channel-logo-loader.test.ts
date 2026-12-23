// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChannelLogoLoader } from './channel-logo-loader';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fixture() {
  const loader = new ChannelLogoLoader();
  const preload = vi.spyOn(loader, 'preload').mockResolvedValue(true);
  const list = document.createElement('div');
  const slot = document.createElement('div');
  list.appendChild(document.createElement('div')).appendChild(slot);
  const show = (index: number) => {
    list.scrollTop = index * 88;
    slot.dataset.logoSrc = `http://host/${index}`;
    loader.update(list, () => true);
  };
  return { loader, preload, slot, show };
}

it('loads a single step immediately but skips transient rows during a burst', async () => {
  const { show, slot, preload } = fixture();
  show(0);
  await vi.advanceTimersByTimeAsync(300);
  show(1);
  expect(preload).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(80);
  show(2);
  expect(slot.firstElementChild).toBeNull();
  await vi.advanceTimersByTimeAsync(80);
  show(3);
  show(3);
  expect(preload).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(300);
  expect(preload.mock.calls.map(([src]) => src)).toEqual(['http://host/0', 'http://host/1', 'http://host/3']);
  expect(slot.querySelector('img')?.getAttribute('src')).toBe('http://host/3');
});

it('reuses an in-flight preload for a row still visible when rapid scrolling starts', async () => {
  const loader = new ChannelLogoLoader();
  const slot = document.createElement('div');
  slot.dataset.logoSrc = 'http://host/a';
  const image = document.createElement('img');
  const create = vi.spyOn(window, 'Image').mockImplementation(function () { return image; });
  loader.load([], 0);
  loader.load([slot], 1);
  await vi.advanceTimersByTimeAsync(80);
  loader.load([slot], 2);
  image.dispatchEvent(new Event('load'));
  await vi.advanceTimersByTimeAsync(300);
  expect(create).toHaveBeenCalledTimes(1);
  expect(slot.querySelector('img')?.getAttribute('src')).toBe(slot.dataset.logoSrc);
});

it('cancels deferred requests on exit and loads immediately on reentry', async () => {
  const { loader, show, preload } = fixture();
  show(0);
  show(1);
  show(2);
  loader.cancel();
  await vi.advanceTimersByTimeAsync(300);
  expect(preload).not.toHaveBeenCalledWith('http://host/2');
  show(3);
  expect(preload).toHaveBeenCalledWith('http://host/3');
});
