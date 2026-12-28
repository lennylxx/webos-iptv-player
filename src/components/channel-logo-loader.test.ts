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

it('limits concurrent logo loads and discards obsolete queued rows', async () => {
  const loader = new ChannelLogoLoader();
  const slots = Array.from({ length: 6 }, (_, n) => {
    const slot = document.createElement('div');
    slot.dataset.logoSrc = 'http://host/' + String(n);
    return slot;
  });
  const finish: Array<(ok: boolean) => void> = [];
  const preload = vi.spyOn(loader, 'preload').mockImplementation(() =>
    new Promise<boolean>(resolve => finish.push(resolve)));
  loader.load(slots.slice(0, 5), 0);
  expect(preload).toHaveBeenCalledTimes(2);
  loader.load([slots[5]], 1);
  finish[0](true);
  await vi.advanceTimersByTimeAsync(50);
  expect(preload.mock.calls.map(([url]) => url)).toEqual(['http://host/0', 'http://host/1', 'http://host/5']);
  finish[2](true);
  await vi.advanceTimersByTimeAsync(50);
  expect(slots[5].querySelector('img')).not.toBeNull();
  expect(slots[0].firstChild).toBeNull();
  loader.cancel();
});

it('frees stalled logo slots on cancel and times out stalled decodes', async () => {
  const loader = new ChannelLogoLoader();
  const images: HTMLImageElement[] = [];
  vi.spyOn(window, 'Image').mockImplementation(function () {
    const image = document.createElement('img');
    images.push(image);
    return image;
  });
  const slots = Array.from({ length: 5 }, (_, i) => {
    const slot = document.createElement('div');
    slot.dataset.logoSrc = 'http://host/' + String(i);
    return slot;
  });
  loader.load(slots.slice(0, 2), 0);
  loader.cancel();
  loader.load(slots.slice(2), 0);
  await vi.advanceTimersByTimeAsync(1);
  expect(images).toHaveLength(4);
  images[2].decode = () => new Promise(() => undefined);
  images[2].dispatchEvent(new Event('load'));
  await vi.advanceTimersByTimeAsync(5100);
  expect(images).toHaveLength(5);
  images[4].dispatchEvent(new Event('load'));
  await vi.advanceTimersByTimeAsync(40);
  expect(slots[4].querySelector('img')).not.toBeNull();
  loader.cancel();
});
