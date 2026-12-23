// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { CONFIG } from '../config';
import { Focus } from '../navigation/focus-scope';
import { StorageService } from '../services/storage-service';
import { ParentalControlService } from '../services/parental-control';
import * as catalog from '../services/xtream-catalog';
import { ParentalControls } from './parental-controls';

const elementFromPoint = document.elementFromPoint;

afterEach(() => {
  Focus.uninstall();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.elementFromPoint = elementFromPoint;
  document.body.replaceChildren();
});

it('updates an item exception without checking every title or category again', async () => {
  vi.useFakeTimers();
  document.elementFromPoint = () => null;
  vi.spyOn(StorageService, 'getPlaylists').mockReturnValue([{
    id: 'a1', name: 'Account', source: 'xtream', url: 'http://host', xtream: { username: 'u', password: 'p' },
  }]);
  vi.spyOn(StorageService, 'setParentalControl').mockImplementation(() => {});
  ParentalControlService.clearRules();
  vi.spyOn(catalog, 'loadVodCategories').mockResolvedValue(
    Array.from({ length: 1000 }, (_, i) => ({ id: String(i), name: 'Group ' + i })),
  );
  const load = vi.spyOn(catalog, 'loadVodStreams').mockResolvedValue(Array.from({ length: 1000 }, (_, i) => ({
    accountId: 'a1', streamId: String(i), categoryId: '0', name: 'Title ' + i,
    poster: '', rating: '', containerExtension: 'mp4',
  })));
  const root = document.createElement('div');
  document.body.appendChild(root);
  const view = new ParentalControls(root, () => {});
  Focus.setBase(() => view.focusScope);
  view.open();
  try {
    const groups = vi.spyOn(ParentalControlService, 'groupProtectedByKey');
    const suggestions = vi.spyOn(ParentalControlService, 'aiSuggestion');
    root.querySelector<HTMLElement>('[data-key="parental-kind:vod"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(groups.mock.calls.length).toBeLessThan(200);
    expect(suggestions.mock.calls.length).toBeLessThan(200);
    groups.mockClear();
    const items = vi.spyOn(ParentalControlService, 'itemRuleByKey');
    root.querySelector<HTMLElement>('[data-parental-item="0"]')!.click();
    expect(root.querySelector('[data-parental-group="0"]')?.textContent).toContain('Partly locked');
    expect(root.querySelector('.parental-column-item')?.textContent).toContain('1 set separately');
    expect(items.mock.calls.length).toBeLessThan(200);
    expect(groups.mock.calls.length).toBeLessThan(200);

    load.mockRejectedValueOnce(new Error('offline'));
    root.querySelector<HTMLElement>('[data-parental-group="1"]')!.click();
    await vi.advanceTimersByTimeAsync(CONFIG.PARENTAL_ITEMS_DELAY_MS);
    expect(load).toHaveBeenLastCalledWith(expect.anything(), '1', expect.anything());
    expect(root.querySelector('.parental-column-item')?.textContent).not.toContain('1 set separately');
  } finally {
    view.close();
    ParentalControlService.reload();
  }
});

it('renders once per mounted VOD group step and loads only the final category', async () => {
  vi.useFakeTimers();
  document.elementFromPoint = () => null;
  vi.spyOn(StorageService, 'getPlaylists').mockReturnValue([{
    id: 'a1', name: 'Account', source: 'xtream', url: 'http://host', xtream: { username: 'u', password: 'p' },
  }]);
  vi.spyOn(catalog, 'loadVodCategories').mockResolvedValue(
    Array.from({ length: 50 }, (_, i) => ({ id: String(i), name: `Group ${i}` })),
  );
  const load = vi.spyOn(catalog, 'loadVodStreams').mockResolvedValue([]);
  const root = document.createElement('div');
  document.body.appendChild(root);
  const view = new ParentalControls(root, () => {});
  Focus.setBase(() => view.focusScope);
  view.open();
  root.querySelector<HTMLElement>('[data-key="parental-kind:vod"]')!.click();
  await vi.advanceTimersByTimeAsync(0);
  root.querySelector<HTMLElement>('[data-parental-group="1"]')!.click();
  await vi.advanceTimersByTimeAsync(0);
  load.mockClear();
  const rendered = vi.spyOn(Focus, 'afterMorph');
  const summaries = vi.spyOn(ParentalControlService, 'suggestionsRevision', 'get');
  for (let index = 2; index <= 15; index++) {
    rendered.mockClear();
    summaries.mockClear();
    view.handleAction('down');
    expect(summaries.mock.calls.length).toBeLessThan(10);
    expect(rendered.mock.calls.filter(([node]) => node === root)).toHaveLength(1);
    expect(root.querySelector('[data-parental-group].active.focused')?.getAttribute('data-parental-group')).toBe(String(index));
  }
  expect(root.querySelector('[data-parental-list="group"]')!.scrollTop).toBeGreaterThan(0);
  expect(load).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(CONFIG.PARENTAL_ITEMS_DELAY_MS);
  expect(load).toHaveBeenCalledOnce();
  expect(load.mock.calls[0][1]).toBe('15');
  view.close();
});
