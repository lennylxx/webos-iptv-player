// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import type { Channel } from '../types';
import type { RecentlyWatchedItem } from '../services/recently-watched';

const { data, customization, playlistMock, epgMock, storageMock, recentMock, toastMock } = vi.hoisted(() => {
  const mk = (o: Partial<Channel>): Channel => ({
    id: '', name: '', logo: '', group: '', url: '', extras: null,
    playlistIds: [], catchup: '', catchupSource: '', catchupDays: 0, ...o,
  });
  const channels: Channel[] = [
    mk({ id: 'a', name: 'Alpha', group: 'News', url: 'http://host/a' }),
    mk({ id: 'b', name: 'Bravo', group: 'Sports', url: 'http://host/b' }),
    mk({ id: 'c', name: 'Charlie', group: 'News', url: 'http://host/c' }),
  ];
  const raw = channels.slice();
  const data = {
    channels, raw, favorites: [] as string[], includeHidden: false,
    unconcealed: null as Channel[] | null,
  };
  const customization = { record: null as unknown };

  return {
    data,
    customization,
    playlistMock: {
      channels,
      complete: true,
      groupsRevision: 0,
      playlistTabs: [] as { id: string; name: string }[],
      getGroupsForPlaylist: () => ['News', 'Sports'],
      getGroupKeyForDisplay: (display: string) => display,
      getByGroup: (_group: string, _playlist?: string): Channel[] => channels,
      getGroupCount: (_group: string, _playlist?: string): number => channels.length,
      indexOf: (ch: Channel) => channels.indexOf(ch),
      indexOfKey: (_key: string): number => -1,
      getByIndex: (i: number) => channels[i] ?? null,
      getUnconcealedChannels: () => data.unconcealed ?? channels,
      applyCustomization: vi.fn(),
      setIncludeHidden: vi.fn(),
    },
    epgMock: {
      mappingRevision: 0,
      programmes: {} as Record<string, unknown[]>,
      getProgrammes(id: string) { return this.programmes[id] ?? null; },
      findChannelId: vi.fn(() => null as string | null),
      getSourceOffsetMinutes: vi.fn(() => 0),
      getNowPlaying: () => null,
      getLocalMappingCandidates: vi.fn((_channel: Channel, _query: string) => [] as Array<{
        id: string;
        channelId: string;
        name: string;
        sourceName: string;
      }>),
      getMappingSearchEntries: vi.fn(),
      getSimilarMappingCandidates: vi.fn((_channel: Channel, _name: string, _limit: number, _skipId?: string) => ({
        candidates: [] as Array<{ id: string; channelId: string; name: string; sourceName: string }>,
        sameName: false,
      })),
    },
    storageMock: {
      getFavorites: () => data.favorites,
      setFavorites: vi.fn((favorites: string[]) => {
        data.favorites = favorites;
        return true;
      }),
      toggleFavorite: vi.fn((key: string) => {
        const index = data.favorites.indexOf(key);
        if (index >= 0) data.favorites.splice(index, 1);
        else data.favorites.push(key);
        return index < 0;
      }),
      getShowHiddenChannels: () => false,
      getChannelCustomization: () => customization.record,
      setChannelCustomization: vi.fn((d: unknown) => { customization.record = d; }),
      clearChannelCustomization: vi.fn(() => { customization.record = null; }),
    },
    recentMock: {
      items: [] as RecentlyWatchedItem[],
      getItems: vi.fn(() => recentMock.items),
      catchupInfo: vi.fn(),
    },
    toastMock: { showToast: vi.fn() },
  };
});

vi.mock('../services/playlist-service', () => ({ PlaylistService: playlistMock }));
vi.mock('../services/epg-service', () => ({ EpgService: epgMock }));
vi.mock('../services/storage-service', () => ({ StorageService: storageMock }));
vi.mock('../services/recently-watched', () => ({ RecentlyWatchedService: recentMock }));
vi.mock('../services/channel-health', () => ({
  ChannelHealthService: { getRecord: () => null },
}));
vi.mock('./toast', () => ({ showToast: toastMock.showToast }));
const { aiMock } = vi.hoisted(() => ({
  aiMock: { ready: false, suggest: vi.fn() },
}));
vi.mock('../services/llm/llm-service', () => ({ LlmService: { isReady: () => aiMock.ready } }));
vi.mock('../services/epg-ai-match', () => ({
  EPG_MATCH_CANDIDATES: 30,
  EPG_MATCH_FEATURE: 'epg-match',
  suggestGuideMatches: aiMock.suggest,
}));
const { workerMock } = vi.hoisted(() => ({ workerMock: { failIndexes: false } }));
vi.mock('../workers/app-worker-client', async () => {
  const { ScopedSearchIndex } = await import('../workers/scoped-search-index');
  const index = new ScopedSearchIndex();
  return {
    retainAppWorker: () => () => undefined,
    runAppWorkerTask: (task: string, payload: never) => {
      if (task === 'mapping-search.index') {
        if (workerMock.failIndexes) return Promise.reject(new Error('App worker failed'));
        return Promise.resolve(index.indexMapping(payload));
      }
      if (task === 'mapping-search.query') {
        return Promise.resolve(index.queryMapping(payload));
      }
      if (task === 'mapping-search.similar') {
        return Promise.resolve(index.similarMapping(payload));
      }
      if (task === 'mapping-search.release') {
        return Promise.resolve(index.releaseMapping(payload));
      }
      return Promise.reject(new Error(`Unexpected worker task: ${task}`));
    },
  };
});

import { ChannelList, type ChannelListOptions } from './channel-list';
import { bindChannelKey, channelKey } from '../utils/channel';
import { ChannelCustomizationService, groupKeyOf } from '../services/channel-customization';
import { Focus } from '../navigation/focus-scope';
import { CONFIG } from '../config';
import { scopeId } from '../test/scope-id';

playlistMock.indexOfKey = (key: string): number => data.channels
  .findIndex(ch => channelKey(ch) === key);
playlistMock.getGroupKeyForDisplay = (display: string): string => {
  for (const key of ChannelCustomizationService.customGroups) {
    if (ChannelCustomizationService.groupLabel(key) === display) return key;
  }
  for (const channel of data.channels) {
    if (channel.group === display) return groupKeyOf(channel);
  }
  return display;
};
playlistMock.getByGroup = (group: string, playlist?: string): Channel[] => {
  const channels = playlist
    ? data.channels.filter(channel => channel.playlistIds.includes(playlist))
    : data.channels;
  if (group === 'builtin:all' || group === 'builtin:recently-watched') return channels;
  if (group === 'builtin:favorites') {
    return channels.filter(channel => data.favorites.includes(channelKey(channel)));
  }
  return channels.filter(channel => channel.group === group.slice('source:'.length));
};
playlistMock.getGroupCount = (group: string, playlist?: string): number =>
  playlistMock.getByGroup(group, playlist).length;

// Mirror PlaylistService: re-derive the visible list from the customization record.
playlistMock.applyCustomization = vi.fn(() => {
  const next = ChannelCustomizationService.applyTo(data.raw, data.includeHidden);
  data.channels.splice(0, data.channels.length, ...next);
  playlistMock.groupsRevision++;
});
playlistMock.setIncludeHidden = vi.fn((on: boolean) => {
  if (data.includeHidden === on) return;
  data.includeHidden = on;
  playlistMock.applyCustomization();
});
playlistMock.getGroupsForPlaylist = (playlist?: string) => {
  const keys: string[] = [];
  const channels = playlist
    ? data.channels.filter(ch => ch.playlistIds.includes(playlist))
    : data.channels;
  for (const ch of channels) {
    const key = groupKeyOf(ch);
    if (key && keys.indexOf(key) < 0) keys.push(key);
  }
  if (!playlist) {
    for (const key of ChannelCustomizationService.customGroups) {
      if (keys.indexOf(key) < 0) keys.push(key);
    }
  }
  return ChannelCustomizationService.sortGroupKeys(keys)
    .map(key => ChannelCustomizationService.groupLabel(key));
};

let container: HTMLElement;
let onSelect: Mock<ChannelListOptions['onChannelSelect']>;
let onEpgMappingChanged: Mock<NonNullable<ChannelListOptions['onEpgMappingChanged']>>;
let onEpgOffsetChanged: Mock<NonNullable<ChannelListOptions['onEpgOffsetChanged']>>;
let list: ChannelList;

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Focus.pointerGone();
  data.favorites = [];
  data.includeHidden = false;
  data.raw.forEach(ch => { ch.playlistIds = []; });
  data.raw[2].group = 'News';
  delete data.raw[2].sourceGroup;
  delete data.raw[2].groupKey;
  customization.record = null;
  ChannelCustomizationService.reload();
  playlistMock.applyCustomization();
  recentMock.items = [];
  workerMock.failIndexes = false;
  recentMock.getItems.mockClear();
  recentMock.catchupInfo.mockReset();
  toastMock.showToast.mockClear();
  playlistMock.playlistTabs = [];
  storageMock.toggleFavorite.mockClear();
  storageMock.setFavorites.mockClear();
  storageMock.setChannelCustomization.mockClear();
  epgMock.mappingRevision = 0;
  epgMock.programmes = {};
  epgMock.findChannelId.mockReset();
  epgMock.findChannelId.mockReturnValue(null);
  epgMock.getSourceOffsetMinutes.mockReset();
  epgMock.getSourceOffsetMinutes.mockReturnValue(0);
  epgMock.getLocalMappingCandidates.mockReset();
  epgMock.getLocalMappingCandidates.mockReturnValue([]);
  epgMock.getSimilarMappingCandidates.mockReset();
  epgMock.getSimilarMappingCandidates.mockReturnValue({ candidates: [], sameName: false });
  aiMock.ready = false;
  aiMock.suggest.mockReset();
  epgMock.getMappingSearchEntries.mockReset();
  epgMock.getMappingSearchEntries.mockImplementation((channel: Channel) =>
    epgMock.getLocalMappingCandidates(channel, '').map(candidate => ({
      ...candidate,
      fields: [candidate.channelId, candidate.name, channel.name],
      sourceIndex: 0,
    })));
  container = document.createElement('div');
  document.body.appendChild(container);
  onSelect = vi.fn<ChannelListOptions['onChannelSelect']>();
  onEpgMappingChanged = vi.fn<NonNullable<ChannelListOptions['onEpgMappingChanged']>>();
  onEpgOffsetChanged = vi.fn<NonNullable<ChannelListOptions['onEpgOffsetChanged']>>();
  list = new ChannelList(container, {
    onChannelSelect: onSelect,
    onChannelsChanged: vi.fn(),
    onEpgMappingChanged,
    onEpgOffsetChanged,
  });
  // The Live view is shown, so its list owns the keys.
  Focus.setBase(() => list.focusScope);
});

function channelItems(): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('.channel-main .channel-item'));
}

function hover(el: HTMLElement): void {
  el.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
}

async function waitForEpgSearch(): Promise<void> {
  await vi.waitFor(() => {
    expect(container.querySelector<HTMLInputElement>('.epg-mapping-search')
      ?.dataset.searchPending).toBe('false');
  });
}

describe('ChannelList edit mode', () => {
  function names(): string[] {
    return channelItems().map(el => el.querySelector('.channel-name')?.textContent?.trim() ?? '');
  }

  function enterEdit(): void {
    list.render();
    list.handleAction('yellow');
  }

  it('waits for the whole channel list before editing it', () => {
    Object.assign(playlistMock, { complete: false });
    try {
      enterEdit();
      expect(list.isEditing).toBe(false);
      expect(toastMock.showToast).toHaveBeenLastCalledWith('Loading channels…');
    } finally {
      Object.assign(playlistMock, { complete: true });
    }
    enterEdit();
    expect(list.isEditing).toBe(true);
  });

  it('still waits for the whole list when a PIN entered during the load lets editing in', () => {
    let proceed: (() => void) | null = null;
    list = new ChannelList(container, {
      onChannelSelect: onSelect,
      onChannelsChanged: vi.fn(),
      onEpgMappingChanged,
      onEpgOffsetChanged,
      authorizeEdit: next => { proceed = next; },
    });
    enterEdit();
    Object.assign(playlistMock, { complete: false });
    try {
      proceed!();
      expect(list.isEditing).toBe(false);
      expect(toastMock.showToast).toHaveBeenLastCalledWith('Loading channels…');
    } finally {
      Object.assign(playlistMock, { complete: true });
    }
  });

  it('yellow enters edit mode and yellow again leaves it', () => {
    enterEdit();
    expect(list.isEditing).toBe(true);
    expect(container.querySelector('.edit-hints')).not.toBeNull();
    expect(container.querySelector('.channel-edit-btn')).toBeNull();
    expect(container.querySelector('.channel-edit-btn-spacer')).not.toBeNull();
    list.handleAction('yellow');
    expect(list.isEditing).toBe(false);
    expect(container.querySelector('.favorite-hints')).toBeNull();
    expect(container.querySelector('.channel-hints')).toBeNull();
  });

  it('keeps the EPG actions on the bar when the Tidy up label only rounds a pixel wider', () => {
    const label = (el: Element): boolean => el.classList.contains('edit-tidy-label');
    const restore: Array<() => void> = [];
    const stub = <T extends object>(proto: T, name: string, descriptor: PropertyDescriptor): void => {
      const own = Object.getOwnPropertyDescriptor(proto, name);
      Object.defineProperty(proto, name, { configurable: true, ...descriptor });
      restore.push(() => (own ? Object.defineProperty(proto, name, own) : delete (proto as Record<string, unknown>)[name]));
    };
    const box = (width: number): DOMRect => ({
      x: 0, y: 0, top: 0, left: 0, bottom: 0, right: width, width, height: 0, toJSON: () => ({}),
    });
    let textWidth = 100.4;
    stub(HTMLElement.prototype, 'scrollWidth', { get(this: Element) { return label(this) ? 101 : 0; } });
    stub(HTMLElement.prototype, 'clientWidth', { get(this: Element) { return label(this) ? 100 : 0; } });
    const elementRect = Element.prototype.getBoundingClientRect;
    stub(Element.prototype, 'getBoundingClientRect', {
      value(this: Element) { return label(this) ? box(100.4) : elementRect.call(this); },
    });
    stub(Range.prototype, 'getBoundingClientRect', { value: () => box(textWidth) });
    try {
      enterEdit();
      expect(container.querySelector('[data-epg-action]')).not.toBeNull();
      expect(container.querySelector('[data-epg-menu]')).toBeNull();

      list.handleAction('yellow');
      textWidth = 140;
      enterEdit();
      expect(container.querySelector('[data-epg-action]')).toBeNull();
      expect(container.querySelector('[data-epg-menu]')).not.toBeNull();
    } finally {
      for (const undo of restore.reverse()) undo();
    }
  });

  describe('ChannelList favorite management', () => {
    function openFavorites(): void {
      data.favorites = data.channels.map(channelKey);
      list.render();
      hover(container.querySelector<HTMLElement>('[data-group="builtin:favorites"]')!);
      list.handleAction('select');
    }

    function manageFavorites(): void {
      openFavorites();
      hover(container.querySelector<HTMLElement>('[data-favorite-manage]')!);
      list.handleAction('select');
    }

    it.each(['green', 'red'])('removes both favorites on a shared row with %s', action => {
      const original = data.channels[0];
      const shared = { ...original, playlistIds: ['m', 'x'] };
      const manual = channelKey(shared);
      bindChannelKey(shared, 'xc:x:101');
      data.channels[0] = shared;
      try {
        if (action === 'red') manageFavorites();
        else openFavorites();
        data.favorites.push(manual);
        hover(channelItems()[0]);
        if (action === 'red') list.handleAction('select');
        list.handleAction(action === 'red' ? 'red' : 'green');
        expect(data.favorites).toEqual(data.channels.slice(1).map(channelKey));
      } finally {
        data.channels[0] = original;
      }
    });

    it('plays a favorite outside management mode', () => {
      openFavorites();
      expect(list.isEditing).toBe(false);
      expect(container.querySelector('.favorite-checkbox')).toBeNull();
      expect(container.querySelector('[data-favorite-manage]')).not.toBeNull();
      expect(container.querySelector('[data-favorite-manage] .key-ok')).toBeNull();
      expect(channelItems().every(item =>
        !item.querySelector('.channel-name .favorite-glyph'))).toBe(true);
      hover(channelItems()[0]);
      list.handleAction('select');
      expect(onSelect).toHaveBeenCalledWith(
        0,
        undefined,
        { group: 'builtin:favorites', playlist: undefined },
        'expand-current',
      );
    });

    it('asks the edit guard before the pencil opens editing from favorites management', () => {
      const authorizeEdit = vi.fn();
      list = new ChannelList(container, {
        onChannelSelect: onSelect,
        onChannelsChanged: vi.fn(),
        onEpgMappingChanged,
        onEpgOffsetChanged,
        authorizeEdit,
      });
      manageFavorites();
      hover(container.querySelector<HTMLElement>('[data-edit-channels]')!);
      list.handleAction('select');

      expect(authorizeEdit).toHaveBeenCalledTimes(1);
      expect(container.querySelector('.channel-view.editing')).toBeNull();
    });

    it('uses a multi-select mode when editing favorites', () => {
      manageFavorites();
      expect(list.isEditing).toBe(true);
      expect(container.querySelector('.favorite-hints')?.textContent).toContain('Select all');
      expect(container.querySelectorAll('.favorite-checkbox')).toHaveLength(3);
      expect(container.querySelector('.favorite-hints .key-green')).toBeNull();
      expect(container.querySelector('.favorite-hints .key-red')).not.toBeNull();

      hover(channelItems()[0]);
      list.handleAction('select');
      hover(channelItems()[1]);
      list.handleAction('select');
      expect(container.querySelectorAll('.favorite-selected')).toHaveLength(2);
      expect(container.querySelector('.favorite-hints')?.textContent)
        .toContain('Remove selected (2)');

      list.handleAction('red');
      expect(storageMock.setFavorites).toHaveBeenCalledWith([channelKey(data.channels[2])]);
      expect(channelItems()).toHaveLength(1);
    });

    it('blue selects all favorites and toggles back to none', () => {
      manageFavorites();
      list.handleAction('blue');
      expect(container.querySelectorAll('.favorite-selected')).toHaveLength(3);
      expect(container.querySelector('.favorite-hints')?.textContent)
        .toContain('Deselect all');
      list.handleAction('blue');
      expect(container.querySelectorAll('.favorite-selected')).toHaveLength(0);
      expect(container.querySelector('.favorite-hints')?.textContent).toContain('Select all');
    });

    it('keeps the management footer after removing every favorite', () => {
      manageFavorites();
      list.handleAction('blue');
      list.handleAction('red');
      expect(channelItems()).toHaveLength(0);
      expect(container.querySelector('.empty-state')).not.toBeNull();
      expect(container.querySelector('.favorite-hints')).not.toBeNull();
      expect(container.querySelector('[data-favorite-action="yellow"]')).not.toBeNull();
      expect(container.querySelector('.channel-view')?.classList.contains('has-channel-hints'))
        .toBe(true);
    });

    it('navigates favorites with the channel up and down keys', () => {
      manageFavorites();
      const items = channelItems();
      items.forEach((item, index) => {
        const top = index * 100;
        item.getBoundingClientRect = () => ({
          x: 400, y: top, top, bottom: top + 84,
          left: 400, right: 1000, width: 600, height: 84,
          toJSON: () => ({}),
        });
      });
      hover(items[1]);
      list.handleAction('channel_up');
      Focus.flush();
      expect(items[0].classList.contains('focused')).toBe(true);
      list.handleAction('channel_down');
      Focus.flush();
      expect(items[1].classList.contains('focused')).toBe(true);
    });

    it('requires a selection before removing favorites', () => {
      manageFavorites();
      list.handleAction('red');
      expect(storageMock.setFavorites).not.toHaveBeenCalled();
      expect(toastMock.showToast).toHaveBeenCalledWith(
        'Select at least one favorite first.',
      );
    });

    it('keeps the selection when favorites cannot be saved', () => {
      manageFavorites();
      hover(channelItems()[0]);
      list.handleAction('select');
      storageMock.setFavorites.mockReturnValueOnce(false);
      list.handleAction('red');
      expect(container.querySelectorAll('.favorite-selected')).toHaveLength(1);
      expect(channelItems()).toHaveLength(3);
    });

    it('removes only the selected query-identified favorite', () => {
      const originalUrls = data.raw.map(channel => channel.url);
      try {
        data.raw[0].url = 'http://host/a?id=1';
        data.raw[1].url = 'http://host/a?id=2';
        data.favorites = [channelKey(data.raw[0]), channelKey(data.raw[1])];
        list.render();
        hover(container.querySelector<HTMLElement>('[data-group="builtin:favorites"]')!);
        list.handleAction('select');
        hover(container.querySelector<HTMLElement>('[data-favorite-manage]')!);
        list.handleAction('select');
        hover(channelItems()[0]);
        list.handleAction('select');
        list.handleAction('red');
        expect(data.favorites).toEqual([channelKey(data.raw[1])]);
      } finally {
        data.raw.forEach((channel, index) => { channel.url = originalUrls[index]; });
      }
    });

    it('keeps the pencil for channel editing', () => {
      openFavorites();
      const pencil = container.querySelector<HTMLElement>('.channel-edit-btn');
      expect(pencil).not.toBeNull();
      hover(pencil!);
      list.handleAction('select');
      expect(container.querySelector('.favorite-hints')).toBeNull();
      expect(container.querySelector('.edit-hints')).not.toBeNull();
    });

    it('keeps the yellow-key channel editor shortcut in Favorites', () => {
      openFavorites();
      list.handleAction('yellow');
      expect(list.isEditing).toBe(true);
      expect(container.querySelector('.favorite-hints')).toBeNull();
      expect(container.querySelector('[data-edit-action="green"]')).not.toBeNull();
    });
  });

  it('back leaves edit mode and is not consumed outside it', () => {
    list.render();
    expect(list.handleBack()).toBe(false);
    enterEdit();
    expect(list.handleBack()).toBe(true);
    expect(list.isEditing).toBe(false);
  });

  it('back completes edit mode even while an item is selected', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    expect(container.querySelector('.grabbed')).not.toBeNull();
    expect(list.handleBack()).toBe(true);
    expect(list.isEditing).toBe(false);
  });

  it('shows Back as another way to complete editing', () => {
    enterEdit();
    const back = container.querySelector('.edit-key.key-back');
    expect(back?.querySelector('svg')).not.toBeNull();
    expect(back?.textContent).toBe('');
    expect(back?.parentElement?.textContent).toContain('Done');
    expect(back?.parentElement?.querySelector('.key-yellow')).not.toBeNull();
    expect(back?.parentElement?.querySelector('.edit-key-separator')?.textContent).toBe('/');
  });

  it('green stays the favorite toggle outside edit mode', () => {
    list.render();
    hover(channelItems()[0]);
    list.handleAction('green');
    expect(storageMock.toggleFavorite).toHaveBeenCalledTimes(1);
    expect(ChannelCustomizationService.customized).toBe(false);
  });

  it('select grabs a channel and up/down reorders and persists it', () => {
    enterEdit();
    hover(channelItems()[2]);
    list.handleAction('select');
    expect(channelItems()[2].classList.contains('grabbed')).toBe(true);

    expect(list.handleAction('up')).toBe(true);
    list.handleAction('up');
    expect(names()).toEqual(['Charlie', 'Alpha', 'Bravo']);
    expect(storageMock.setChannelCustomization).toHaveBeenCalled();

    // Focus follows the grabbed row so a second move continues from there.
    expect(channelItems()[0].classList.contains('grabbed')).toBe(true);
    list.handleAction('select');
    expect(container.querySelector('.grabbed')).toBeNull();
  });

  it('keeps channels concealed by parental controls in the saved order', () => {
    const concealed = { ...data.channels[0], id: 'd', name: 'Delta', url: 'http://host/d' };
    data.unconcealed = [data.channels[0], concealed, data.channels[1], data.channels[2]];
    try {
      enterEdit();
      hover(channelItems()[2]);
      list.handleAction('select');
      list.handleAction('up');

      const record = customization.record as { order: string[] };
      const byKey = new Map(data.unconcealed.map(ch => [channelKey(ch), ch.name]));
      expect(record.order.map(key => byKey.get(key))).toEqual(['Alpha', 'Delta', 'Charlie', 'Bravo']);
    } finally {
      data.unconcealed = null;
    }
  });

  it('drags a channel with the Magic Remote mouse sequence', () => {
    enterEdit();
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => channelItems()[2];
    channelItems()[2].dispatchEvent(new MouseEvent('mousedown', {
      button: 0, clientX: 100, clientY: 250, bubbles: true,
    }));
    document.elementFromPoint = originalElementFromPoint;

    hover(channelItems()[0]);
    Focus.pointer(100, 10);
    document.dispatchEvent(new MouseEvent('mouseup', {
      button: 0, clientX: 100, clientY: 10, bubbles: true,
    }));
    container.dispatchEvent(new MouseEvent('click', {
      button: 0, clientX: 100, clientY: 10, bubbles: true,
    }));

    expect(names()).toEqual(['Charlie', 'Alpha', 'Bravo']);
    expect(container.querySelector('.grabbed')).toBeNull();
    expect(storageMock.setChannelCustomization).toHaveBeenCalled();
  });

  it('does not drag when OK wobbles the pointer onto a neighboring row', () => {
    enterEdit();
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => channelItems()[1];
    Focus.pointer(100, 199);
    channelItems()[1].dispatchEvent(new MouseEvent('mousedown', {
      button: 0, clientX: 100, clientY: 199, bubbles: true,
    }));
    document.elementFromPoint = originalElementFromPoint;

    hover(channelItems()[2]);
    Focus.pointer(100, 201);
    document.dispatchEvent(new MouseEvent('mouseup', {
      button: 0, clientX: 100, clientY: 201, bubbles: true,
    }));

    expect(names()).toEqual(['Alpha', 'Bravo', 'Charlie']);
    expect(container.querySelector('.grabbed')).toBeNull();
    expect(storageMock.setChannelCustomization).not.toHaveBeenCalled();
  });

  it('starts a drag once the pointer moves on within the row it entered', () => {
    enterEdit();
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => channelItems()[0];
    Focus.pointer(100, 95);
    channelItems()[0].dispatchEvent(new MouseEvent('mousedown', {
      button: 0, clientX: 100, clientY: 95, bubbles: true,
    }));
    document.elementFromPoint = originalElementFromPoint;

    // One step crosses into row 2 below the drag distance, and Chromium
    // hovers it before the step's move lands.
    hover(channelItems()[1]);
    Focus.pointer(100, 101);
    expect(container.querySelector('.grabbed')).toBeNull();
    // Moving on inside row 2 brings no new hover.
    Focus.pointer(100, 110);
    Focus.pointer(100, 120);
    expect(container.querySelector('.grabbed')).not.toBeNull();

    document.dispatchEvent(new MouseEvent('mouseup', {
      button: 0, clientX: 100, clientY: 120, bubbles: true,
    }));
    expect(names()).toEqual(['Bravo', 'Alpha', 'Charlie']);
    expect(container.querySelector('.grabbed')).toBeNull();
  });

  it('drops a held press when Back leaves edit mode', () => {
    enterEdit();
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => channelItems()[2];
    Focus.pointer(100, 250);
    channelItems()[2].dispatchEvent(new MouseEvent('mousedown', {
      button: 0, clientX: 100, clientY: 250, bubbles: true,
    }));
    document.elementFromPoint = originalElementFromPoint;
    // A hover short of the drag distance waits for the next move.
    hover(channelItems()[1]);

    expect(list.handleBack()).toBe(true);
    expect(list.isEditing).toBe(false);
    Focus.pointer(100, 150);
    hover(channelItems()[0]);
    Focus.pointer(100, 10);

    expect(container.querySelector('.grabbed')).toBeNull();
    expect(names()).toEqual(['Alpha', 'Bravo', 'Charlie']);
    expect(storageMock.setChannelCustomization).not.toHaveBeenCalled();
    document.dispatchEvent(new MouseEvent('mouseup', {
      button: 0, clientX: 100, clientY: 10, bubbles: true,
    }));
  });

  it('drops its document listeners once a new list replaces it', () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const subscribe = Focus.onPointer.bind(Focus);
    const unsubscribed: Array<ReturnType<typeof vi.fn>> = [];
    const onPointer = vi.spyOn(Focus, 'onPointer').mockImplementation((listener) => {
      const stop = vi.fn(subscribe(listener));
      unsubscribed.push(stop);
      return stop;
    });
    const other = document.createElement('div');
    document.body.appendChild(other);
    const replaced = new ChannelList(other, { onChannelSelect: vi.fn() });
    const added = add.mock.calls.map(([type, listener]) => [type, listener]);
    expect(added.map(([type]) => type)).toContain('mouseup');
    expect(unsubscribed).toHaveLength(1);
    expect(unsubscribed[0]).not.toHaveBeenCalled();

    list = new ChannelList(container, { onChannelSelect: onSelect });
    expect(remove.mock.calls.map(([type, listener]) => [type, listener]))
      .toEqual(expect.arrayContaining(added));
    expect(unsubscribed[0]).toHaveBeenCalledTimes(1);
    expect(replaced.focusScope).not.toBe(list.focusScope);
    add.mockRestore();
    remove.mockRestore();
    onPointer.mockRestore();
    other.remove();
  });

  it('ends a drag released outside the list', () => {
    enterEdit();
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => channelItems()[2];
    channelItems()[2].dispatchEvent(new MouseEvent('mousedown', {
      button: 0, clientX: 100, clientY: 250, bubbles: true,
    }));
    document.elementFromPoint = originalElementFromPoint;
    hover(channelItems()[0]);
    Focus.pointer(100, 10);
    expect(container.querySelector('.grabbed')).not.toBeNull();

    document.body.dispatchEvent(new MouseEvent('mouseup', { button: 0, bubbles: true }));

    expect(names()).toEqual(['Charlie', 'Alpha', 'Bravo']);
    expect(container.querySelector('.grabbed')).toBeNull();
    expect(storageMock.setChannelCustomization).toHaveBeenCalled();
  });

  it('does not move a grabbed channel past the ends of the list', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    list.handleAction('up');
    expect(names()).toEqual(['Alpha', 'Bravo', 'Charlie']);
  });

  it('up/down navigates instead of reordering while nothing is grabbed', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('down');
    expect(names()).toEqual(['Alpha', 'Bravo', 'Charlie']);
    expect(storageMock.setChannelCustomization).not.toHaveBeenCalled();
  });

  it('green hides the selected channel, which stays visible but marked while editing', () => {
    enterEdit();
    hover(channelItems()[1]);
    list.handleAction('select');
    list.handleAction('green');
    expect(channelItems()).toHaveLength(3);
    expect(channelItems()[1].classList.contains('hidden-entry')).toBe(true);
    expect(ChannelCustomizationService.isHidden(channelKey(data.raw[1]))).toBe(true);

    list.handleAction('yellow');
    expect(names()).toEqual(['Alpha', 'Charlie']);
  });

  it('shows a toast instead of hiding the hovered channel when none is selected', () => {
    enterEdit();
    hover(channelItems()[1]);
    list.handleAction('green');
    expect(ChannelCustomizationService.isHidden(channelKey(data.raw[1]))).toBe(false);
    expect(toastMock.showToast).toHaveBeenLastCalledWith('Select a channel or group first.');
  });

  it('does not rename or regroup a hovered channel when none is selected', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('blue');
    expect(container.querySelector('.edit-text-input')).toBeNull();
    expect(toastMock.showToast).toHaveBeenLastCalledWith('Select a channel or group first.');

    list.handleAction('red');
    expect(container.querySelector('.group-picker')).toBeNull();
    expect(toastMock.showToast).toHaveBeenLastCalledWith('Select a channel or group first.');
  });

  it('does not map a hovered channel when none is selected', () => {
    enterEdit();
    hover(channelItems()[0]);
    hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
    list.handleAction('select');

    expect(container.querySelector('.epg-mapping-picker')).toBeNull();
    expect(toastMock.showToast).toHaveBeenLastCalledWith('Select a channel first.');
  });

  it('does not adjust EPG time when no channel is selected or matched', () => {
    enterEdit();
    hover(container.querySelector<HTMLElement>('[data-epg-offset-action]')!);
    list.handleAction('select');
    expect(container.querySelector('.epg-offset-picker')).toBeNull();
    expect(toastMock.showToast).toHaveBeenLastCalledWith('Select a channel first.');

    hover(channelItems()[0]);
    list.handleAction('select');
    hover(container.querySelector<HTMLElement>('[data-epg-offset-action]')!);
    list.handleAction('select');
    expect(container.querySelector('.epg-offset-picker')).toBeNull();
    expect(toastMock.showToast).toHaveBeenLastCalledWith(
      'No EPG data is available for this channel. Map it first.',
    );
  });

  it('starts channel EPG correction from the source offset and restores inheritance', () => {
    epgMock.findChannelId.mockReturnValue('source::a');
    epgMock.programmes['source::a'] = [{}];
    epgMock.getSourceOffsetMinutes.mockReturnValue(60);
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    hover(container.querySelector<HTMLElement>('[data-epg-offset-action]')!);
    list.handleAction('select');

    expect(container.querySelector('.epg-offset-current')?.textContent).toBe('+1 h');
    expect(list.focusScope.surface).toBe('live.channels:guide-offset');
    expect(container.querySelector('.channel-edit-overlay-back')?.textContent)
      .toContain('Back');
    expect(container.querySelector('[data-epg-offset-reset]')?.textContent)
      .toContain('Follow source (+1 h)');

    list.handleAction('right');
    const key = channelKey(data.raw[0]);
    expect(ChannelCustomizationService.overrideFor(key)?.epgOffsetDeltaMinutes).toBe(15);
    expect(container.querySelector('.epg-offset-current')?.textContent)
      .toBe('+1 h 15 min');
    expect(channelItems()[0].querySelector('.epg-offset-badge')?.textContent)
      .toContain('+1 h 15 min');
    expect(channelItems()[0].querySelector('.epg-offset-badge svg')).not.toBeNull();
    expect(onEpgOffsetChanged).toHaveBeenCalledTimes(1);

    list.handleAction('left');
    expect(ChannelCustomizationService.overrideFor(key)?.epgOffsetDeltaMinutes).toBeUndefined();

    list.handleAction('left');
    expect(ChannelCustomizationService.overrideFor(key)?.epgOffsetDeltaMinutes).toBe(-15);
    hover(container.querySelector<HTMLElement>('[data-epg-offset-reset]')!);
    list.handleAction('select');
    expect(ChannelCustomizationService.overrideFor(key)?.epgOffsetDeltaMinutes).toBeUndefined();
    expect(container.querySelector('.epg-offset-current')?.textContent).toBe('+1 h');
    expect(channelItems()[0].querySelector('.epg-offset-badge')).toBeNull();
    expect(onEpgOffsetChanged).toHaveBeenCalledTimes(4);

    expect(list.handleBack()).toBe(true);
    expect(container.querySelector('.epg-offset-picker')).toBeNull();
  });

  it('opens rename from the clickable edit toolbar', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    const rename = container.querySelector<HTMLElement>('[data-edit-action="blue"]')!;
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => rename;
    container.dispatchEvent(new MouseEvent('click', {
      clientX: 100, clientY: 100, bubbles: true,
    }));
    document.elementFromPoint = originalElementFromPoint;
    expect(container.querySelector('.edit-text-input')).not.toBeNull();
    expect(list.focusScope.surface).toBe('live.channels:rename');
  });

  it('maps a selected channel to a searched XMLTV candidate and can restore automatic matching',
    async () => {
      const mappedId = `${encodeURIComponent('http://host/epg')}::guide-a`;
      epgMock.getLocalMappingCandidates.mockReturnValue([{
        id: mappedId,
        channelId: 'guide-a',
        name: 'Alpha Guide',
        sourceName: 'Guide',
      }]);
      enterEdit();
      hover(channelItems()[0]);
      list.handleAction('select');
      hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
      list.handleAction('select');
      await waitForEpgSearch();

      const input = container.querySelector<HTMLInputElement>('.epg-mapping-search')!;
      expect(input.value).toBe('Alpha');
      expect(container.querySelector('.channel-edit-overlay-back')?.textContent)
        .toContain('Back');
      expect(container.querySelector('[data-epg-channel=""]')?.textContent)
        .toContain('Automatic matching');
      expect(container.querySelector(`[data-epg-channel="${mappedId}"]`)?.textContent)
        .toContain('Alpha Guide');

      hover(container.querySelector<HTMLElement>(`[data-epg-channel="${mappedId}"]`)!);
      list.handleAction('select');
      expect(ChannelCustomizationService.overrideFor(channelKey(data.raw[0]))?.epgChannelId)
        .toBe(mappedId);
      expect(onEpgMappingChanged).toHaveBeenCalledTimes(1);
      expect(channelItems()[0].querySelector('.epg-mapped-badge')?.textContent?.trim())
        .toBe('EPG mapped');

      hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
      list.handleAction('select');
      await waitForEpgSearch();
      hover(container.querySelector<HTMLElement>('[data-epg-channel=""]')!);
      list.handleAction('select');
      expect(ChannelCustomizationService.overrideFor(channelKey(data.raw[0]))?.epgChannelId)
        .toBeUndefined();
      expect(onEpgMappingChanged).toHaveBeenCalledTimes(2);
    });

  it('updates EPG candidates as the mapping search input changes', async () => {
    enterEdit();
    hover(channelItems()[1]);
    list.handleAction('select');
    hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
    list.handleAction('select');
    const input = container.querySelector<HTMLInputElement>('.epg-mapping-search')!;

    input.value = 'Guide B';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    await waitForEpgSearch();
    expect(input.dataset.searchQuery).toBe('Guide B');
  });

  // Regression: a hover on a footer hint behind the open guide picker lit
  // it beside the picker's search box, which kept the caret.
  it('keeps a hover behind the open guide picker from lighting the list', async () => {
    enterEdit();
    hover(channelItems()[1]);
    list.handleAction('select');
    hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
    list.handleAction('select');
    await waitForEpgSearch();
    expect(list.focusScope.surface).toBe('live.channels:guide-picker');
    const focusedBefore = container.querySelector('.focused');

    const hint = container.querySelector<HTMLElement>('.edit-hints [data-focusable]')!;
    expect(hint.closest('.epg-mapping-picker')).toBeNull();
    hover(hint);
    Focus.flush();

    expect(hint.classList.contains('focused')).toBe(false);
    expect(container.querySelector('.focused')).toBe(focusedBefore);
    expect(list.focusScope.surface).toBe('live.channels:guide-picker');
  });

  it('blurs the search input when hovering an EPG option so only one focus indicator shows', async () => {
    enterEdit();
    hover(channelItems()[1]);
    list.handleAction('select');
    hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
    list.handleAction('select');
    await waitForEpgSearch();
    const input = container.querySelector<HTMLInputElement>('.epg-mapping-search')!;
    input.focus();
    const option = container.querySelector<HTMLElement>('.epg-mapping-option')!;
    hover(option);
    Focus.flush();
    expect(document.activeElement).not.toBe(input);
    expect(option.classList.contains('focused')).toBe(true);
  });

  it('scrolls a grabbed channel back into view when Back closes the group picker', () => {
    const savedRaw = data.raw;
    try {
      // Long enough list that scrollOffset 500 stays scrolled without refocus.
      data.raw = Array.from({ length: 30 }, (_, i) => ({
        id: `c${String(i)}`, name: `Ch ${String(i)}`, url: `http://host/${String(i)}`, group: 'News',
        logo: '', tvgId: '', tvgName: '', index: i, extras: null, playlistIds: ['p1'],
        catchup: '', catchupSource: '', catchupDays: 0,
      }));
      playlistMock.applyCustomization();
      enterEdit();
      hover(channelItems()[0]);
      list.handleAction('select');
      list.handleAction('red');
      expect(container.querySelector('.group-picker')).not.toBeNull();
      const main = container.querySelector<HTMLElement>('.channel-main')!;
      Object.defineProperty(main, 'clientHeight', { configurable: true, value: 400 });
      const virtualizer = (list as unknown as { channelVirtualizer: { scrollOffset: number; setScrollOffset(n: number): void } })
        .channelVirtualizer;
      virtualizer.setScrollOffset(500);
      main.scrollTop = 500;
      expect(list.handleBack()).toBe(true);
      Focus.flush();
      expect(virtualizer.scrollOffset).toBe(0);
      expect(channelItems()[0].classList.contains('focused')).toBe(true);
    } finally {
      data.raw = savedRaw;
      playlistMock.applyCustomization();
    }
  });

  it('logs the fallback for a failing worker once, not again while the retry is pending', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // Only the faked clock (and vi.waitFor's 50 ms polls) can end the delay.
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      const fallbackLogs = (): unknown[][] => error.mock.calls
        .filter(call => call.some(part => part === 'event=search.worker.fallback.used'));
      workerMock.failIndexes = true;
      epgMock.getLocalMappingCandidates.mockImplementation((_channel: Channel, query: string) => [{
        id: `guide-${query}`,
        channelId: `guide-${query}`,
        name: `Guide ${query}`,
        sourceName: 'Guide',
      }]);
      enterEdit();
      hover(channelItems()[1]);
      list.handleAction('select');
      hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
      list.handleAction('select');
      await waitForEpgSearch();
      expect(fallbackLogs()).toHaveLength(1);

      const input = container.querySelector<HTMLInputElement>('.epg-mapping-search')!;
      const type = async (query: string): Promise<void> => {
        input.value = query;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await vi.waitFor(() => expect(container.querySelector(`[data-epg-channel="guide-${query}"]`))
          .not.toBeNull());
      };
      await type('b1');
      vi.advanceTimersByTime(CONFIG.SEARCH.INDEX_RETRY_DELAY_MS - 1000);
      await type('b2');
      expect(fallbackLogs()).toHaveLength(1);

      // The delay passed: the worker is tried, and fails, again.
      vi.advanceTimersByTime(CONFIG.SEARCH.INDEX_RETRY_DELAY_MS);
      await type('b3');
      expect(fallbackLogs()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      error.mockRestore();
    }
  });

  it('reuses the selected channel while the EPG mapping query changes', async () => {
    const indexOfKey = vi.spyOn(playlistMock, 'indexOfKey');
    enterEdit();
    hover(channelItems()[1]);
    list.handleAction('select');
    hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
    list.handleAction('select');
    await waitForEpgSearch();
    indexOfKey.mockClear();

    const input = container.querySelector<HTMLInputElement>('.epg-mapping-search')!;
    input.value = 'Guide B';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await waitForEpgSearch();

    expect(indexOfKey).not.toHaveBeenCalled();
    indexOfKey.mockRestore();
  });

  it('closes the EPG picker when Escape originates from the search input', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
    list.handleAction('select');
    const input = container.querySelector<HTMLInputElement>('.epg-mapping-search')!;

    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape',
      keyCode: 27,
      bubbles: true,
    }));

    expect(container.querySelector('.epg-mapping-picker')).toBeNull();
  });

  it('compacts the EPG picker while the webOS keyboard is visible', async () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
    list.handleAction('select');
    await waitForEpgSearch();

    document.dispatchEvent(new CustomEvent('keyboardStateChange', {
      detail: { visibility: true },
    }));
    expect(container.querySelector('.epg-mapping-picker')?.classList)
      .toContain('keyboard-visible');

    document.dispatchEvent(new CustomEvent('keyboardStateChange', {
      detail: { visibility: false },
    }));
    expect(container.querySelector('.epg-mapping-picker')?.classList)
      .not.toContain('keyboard-visible');
  });

  it('rerenders the virtualized EPG range after the keyboard closes', async () => {
    epgMock.getLocalMappingCandidates.mockReturnValue(Array.from({ length: 120 }, (_, index) => ({
      id: `source::guide-${String(index)}`,
      channelId: `guide-${String(index)}`,
      name: `Guide ${String(index)}`,
      sourceName: 'Guide',
    })));
    const heightMock = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockImplementation(function mockClientHeight(this: HTMLElement): number {
        if (!this.classList.contains('epg-mapping-list')) return 0;
        return this.closest('.keyboard-visible') ? 144 : 420;
      });
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
    list.handleAction('select');
    await waitForEpgSearch();

    document.dispatchEvent(new CustomEvent('keyboardStateChange', {
      detail: { visibility: true },
    }));
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const compactCount = container.querySelectorAll('[data-epg-position]').length;

    document.dispatchEvent(new CustomEvent('keyboardStateChange', {
      detail: { visibility: false },
    }));
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const expandedCount = container.querySelectorAll('[data-epg-position]').length;
    heightMock.mockRestore();

    expect(expandedCount).toBeGreaterThan(compactCount);
  });

  describe('EPG suggestions', () => {
    const guide = (id: string, name: string) => ({ id: `g::${id}`, channelId: id, name, sourceName: 'Guide' });

    // Guide entries whose ids and names don't contain the channel name "Alpha".
    function useGuide(...entries: Array<ReturnType<typeof guide>>): void {
      epgMock.getLocalMappingCandidates.mockReturnValue(entries);
      epgMock.getMappingSearchEntries.mockImplementation(() => entries.map(entry => ({
        ...entry,
        fields: [entry.channelId, entry.name.toLowerCase()],
        sourceIndex: 0,
      })));
    }

    async function openPicker(): Promise<void> {
      enterEdit();
      hover(channelItems()[0]);
      list.handleAction('select');
      hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
      list.handleAction('select');
      await waitForEpgSearch();
    }

    function rows(): string[] {
      return Array.from(container.querySelectorAll<HTMLElement>('.epg-mapping-option'))
        .sort((a, b) => Number(a.dataset.epgPosition) - Number(b.dataset.epgPosition))
        .map(row => row.querySelector('.epg-mapping-name')?.textContent ?? row.textContent!.trim());
    }

    function topOf(selector: string): number {
      return parseFloat(container.querySelector<HTMLElement>(selector)!.style.top);
    }

    async function type(text: string): Promise<void> {
      const input = container.querySelector<HTMLInputElement>('.epg-mapping-search')!;
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await waitForEpgSearch();
    }

    it('lists similar names under a caption when no guide channel contains the search', async () => {
      useGuide(guide('g1', 'Al-pha HD'), guide('g2', 'Delta Sports'));
      await openPicker();

      expect(rows()).toEqual(['Automatic matching', 'Al-pha HD']);
      const caption = container.querySelector<HTMLElement>('.epg-mapping-caption')!;
      expect(caption.textContent).toBe('Similar names');
      expect(topOf('[data-epg-position="1"]') - topOf('.epg-mapping-caption')).toBe(40);
      expect(container.querySelector('.epg-mapping-empty')).toBeNull();

      await type('Al-pha');
      expect(container.querySelector('.epg-mapping-caption')).toBeNull();
      await type('Al pha');
      expect(rows()).toEqual(['Automatic matching', 'Al-pha HD']);
      expect(container.querySelector('.epg-mapping-caption')).not.toBeNull();
    });

    it('lists similar names after the current mapping, which alone contains nothing typed', async () => {
      useGuide(guide('g1', 'Al-pha HD'), guide('g2', 'Delta Sports'));
      ChannelCustomizationService.setEpgChannel(channelKey(data.channels[0]), 'g::g2');
      await openPicker();

      expect(rows()).toEqual(['Automatic matching', 'Delta Sports', 'Al-pha HD']);
      expect(topOf('[data-epg-position="2"]') - topOf('.epg-mapping-caption')).toBe(40);
    });

    it('puts AI picks first with a badge, the caption after them, without a second copy below', async () => {
      aiMock.ready = true;
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      useGuide(guide('g1', 'Al-pha One'), guide('g2', 'Al-pha Two'));
      aiMock.suggest.mockResolvedValue(['g::g2']);
      await openPicker();

      await vi.waitFor(() => expect(container.querySelector('.epg-mapping-ai')).not.toBeNull());
      expect(rows()).toEqual(['Automatic matching', 'Al-pha Two', 'Al-pha One']);
      expect(container.querySelector('[data-epg-position="1"] .epg-mapping-ai')?.textContent).toBe('AI suggestion');
      expect(container.querySelectorAll('.epg-mapping-ai')).toHaveLength(1);
      expect(topOf('[data-epg-position="2"]') - topOf('.epg-mapping-caption')).toBe(40);
      expect(aiMock.suggest).toHaveBeenCalledWith({ name: 'Alpha', group: 'News' }, expect.any(Array), expect.any(AbortSignal));
      expect(log.mock.calls.map(args => args.join(' ')).join('\n'))
        .toMatch(/event=epg\.match\.ai outcome=found candidates=2 picks=1/);

      // Picks belong to the search the picker opened with.
      await type('Al-pha O');
      expect(container.querySelector('.epg-mapping-ai')).toBeNull();
      await type('Alpha');
      expect(container.querySelector('.epg-mapping-ai')).not.toBeNull();

      hover(container.querySelector<HTMLElement>('[data-epg-position="1"]')!);
      list.handleAction('select');
      expect(ChannelCustomizationService.overrideFor(channelKey(data.channels[0]))?.epgChannelId).toBe('g::g2');
    });

    function deferAiAnswer(): (ids: string[]) => void {
      let answer: (ids: string[]) => void = () => {};
      aiMock.ready = true;
      aiMock.suggest.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      return (ids) => answer(ids);
    }

    const tenAlike = () => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => guide(`g${n}`, `Al-pha ${n}`));

    it('keeps the focused row in place as picks arrive', async () => {
      const answer = deferAiAnswer();
      useGuide(...tenAlike());
      await openPicker();
      await vi.waitFor(() => expect(aiMock.suggest).toHaveBeenCalled());
      for (let i = 0; i < 7; i++) list.handleAction('down');
      expect((document.activeElement as HTMLElement | null)?.dataset.epgChannel).toBe('g::g6');
      const scroller = container.querySelector<HTMLElement>('.epg-mapping-list')!;
      expect(scroller.scrollTop).toBeGreaterThan(0);
      const screenTop = (): number => topOf('[data-epg-channel="g::g6"]') - scroller.scrollTop;
      const top = screenTop();

      answer(['g::g9']);
      await vi.waitFor(() => expect(container.querySelector('.epg-mapping-ai')).not.toBeNull());

      expect((document.activeElement as HTMLElement | null)?.dataset.epgChannel).toBe('g::g6');
      expect(screenTop()).toBe(top);
    });

    it('scrolls no further than the list when picks arrive above a short list', async () => {
      const answer = deferAiAnswer();
      useGuide(guide('g1', 'Al-pha One'), guide('g2', 'Al-pha Two'));
      await openPicker();
      await vi.waitFor(() => expect(aiMock.suggest).toHaveBeenCalled());
      list.handleAction('down');
      list.handleAction('down');
      expect((document.activeElement as HTMLElement | null)?.dataset.epgChannel).toBe('g::g1');

      answer(['g::g2']);
      await vi.waitFor(() => expect(container.querySelector('.epg-mapping-ai')).not.toBeNull());

      expect((document.activeElement as HTMLElement | null)?.dataset.epgChannel).toBe('g::g1');
      expect(container.querySelector<HTMLElement>('.epg-mapping-list')!.scrollTop).toBe(0);
    });

    it('keeps the first row in view in place when picks arrive while the search has focus', async () => {
      const answer = deferAiAnswer();
      useGuide(...tenAlike());
      await openPicker();
      await vi.waitFor(() => expect(aiMock.suggest).toHaveBeenCalled());
      const scroller = container.querySelector<HTMLElement>('.epg-mapping-list')!;
      scroller.scrollTop = 200;
      scroller.dispatchEvent(new Event('scroll'));
      // Rows start at 0, 112 (after the caption), 184, 256: g3 is the first wholly in view.
      const screenTop = (): number => topOf('[data-epg-channel="g::g3"]') - scroller.scrollTop;
      const top = screenTop();

      answer(['g::g8']);
      await vi.waitFor(() => expect(container.querySelector('.epg-mapping-ai')).not.toBeNull());

      expect(document.activeElement?.classList.contains('epg-mapping-search')).toBe(true);
      expect(screenTop()).toBe(top);
    });

    it('asks the page for no similar names for AI while the worker waits to index again', async () => {
      aiMock.ready = true;
      const { WorkerMappingSearch } = await import('../workers/mapping-search-client');
      const { IndexRetryPendingError } = await import('../workers/index-retry');
      const similar = vi.spyOn(WorkerMappingSearch.prototype, 'similar')
        .mockRejectedValue(new IndexRetryPendingError('retry pending'));
      try {
        useGuide(guide('g1', 'Al-pha One'));
        await openPicker();
        await Promise.resolve();

        expect(similar).toHaveBeenCalled();
        expect(epgMock.getSimilarMappingCandidates).not.toHaveBeenCalled();
        expect(aiMock.suggest).not.toHaveBeenCalled();
      } finally {
        similar.mockRestore();
      }
    });

    it('keeps a focused row below the caption in place when a lower pick moves the caption', async () => {
      aiMock.ready = true;
      let answer: (ids: string[]) => void = () => {};
      aiMock.suggest.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      useGuide(...tenAlike());
      await openPicker();
      await vi.waitFor(() => expect(aiMock.suggest).toHaveBeenCalled());
      list.handleAction('down');
      list.handleAction('down');
      list.handleAction('down');
      expect((document.activeElement as HTMLElement | null)?.dataset.epgChannel).toBe('g::g2');
      const scroller = container.querySelector<HTMLElement>('.epg-mapping-list')!;
      const screenTop = (): number => topOf('[data-epg-channel="g::g2"]') - scroller.scrollTop;
      const top = screenTop();

      answer(['g::g4']);
      await vi.waitFor(() => expect(container.querySelector('.epg-mapping-ai')).not.toBeNull());

      expect((document.activeElement as HTMLElement | null)?.dataset.epgChannel).toBe('g::g2');
      expect(screenTop()).toBe(top);
    });

    it('keeps wheel-scrolled focus on a row wholly on screen below the caption', async () => {
      useGuide(...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => guide(`g${n}`, `Al-pha ${n}`)));
      await openPicker();
      for (let i = 0; i < 10; i++) list.handleAction('down');
      const scroller = container.querySelector<HTMLElement>('.epg-mapping-list')!;

      scroller.scrollTop = 100;
      scroller.dispatchEvent(new Event('scroll'));

      // Rows start at 0, 112 (after the caption), 184, … 400, 472: row 6 ends below 520.
      await vi.waitFor(() => expect((document.activeElement as HTMLElement | null)?.dataset.epgPosition).toBe('5'));
    });

    it('lists no similar names on the page while the worker waits to index again', async () => {
      workerMock.failIndexes = true;
      vi.spyOn(console, 'error').mockImplementation(() => {});
      useGuide(guide('g1', 'Al-pha One'));
      // The page's own search finds nothing containing the text.
      epgMock.getLocalMappingCandidates.mockReturnValue([]);
      epgMock.getSimilarMappingCandidates.mockReturnValue({ candidates: [guide('g1', 'Al-pha One')], sameName: false });
      try {
        await openPicker();
        expect(epgMock.getSimilarMappingCandidates).toHaveBeenCalledTimes(1);
        await type('Al pha');
        await type('Al ph');
        expect(epgMock.getSimilarMappingCandidates).toHaveBeenCalledTimes(1);
      } finally {
        workerMock.failIndexes = false;
      }
    });

    it('asks no AI model when a guide channel already has the name, tags aside', async () => {
      aiMock.ready = true;
      useGuide(guide('g1', 'UK: ALPHA HD'), guide('g2', 'Al-pha One'));
      await openPicker();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(aiMock.suggest).not.toHaveBeenCalled();
    });

    it('drops picks that answer after the picker closed, even when it reopened', async () => {
      aiMock.ready = true;
      const answers: Array<(ids: string[]) => void> = [];
      aiMock.suggest.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
      useGuide(guide('g1', 'Al-pha One'));
      await openPicker();
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      const signal = aiMock.suggest.mock.calls[0][2] as AbortSignal;

      list.handleBack();
      expect(signal.aborted).toBe(true);
      hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
      list.handleAction('select');
      await waitForEpgSearch();
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[0](['g::g1']);
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(container.querySelector('.epg-mapping-ai')).toBeNull();
    });

    it('drops a pick whose guide channel went away', async () => {
      aiMock.ready = true;
      aiMock.suggest.mockResolvedValue(['g::g2']);
      useGuide(guide('g1', 'Al-pha One'), guide('g2', 'Al-pha Two'));
      await openPicker();
      await vi.waitFor(() => expect(container.querySelector('.epg-mapping-ai')).not.toBeNull());

      useGuide(guide('g1', 'Al-pha One'));
      epgMock.mappingRevision++;
      list.render();
      await waitForEpgSearch();

      expect(container.querySelector('.epg-mapping-ai')).toBeNull();
      expect(rows()).toEqual(['Automatic matching', 'Al-pha One']);
    });

    it('records a failed request and keeps the similar names', async () => {
      aiMock.ready = true;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { LlmError } = await import('../services/llm/client');
      aiMock.suggest.mockRejectedValue(new LlmError('quota', 'HTTP 429', 429));
      useGuide(guide('g1', 'Al-pha One'));
      await openPicker();

      await vi.waitFor(() => expect(warn.mock.calls.map(args => args.join(' ')).join('\n'))
        .toMatch(/event=epg\.match\.ai outcome=failed reason=quota candidates=1 picks=0/));
      expect(rows()).toEqual(['Automatic matching', 'Al-pha One']);
    });
  });

  it('keeps an empty EPG search focused when the pointer crosses candidates', async () => {
    epgMock.getLocalMappingCandidates.mockReturnValue([{
      id: 'source::guide-a',
      channelId: 'guide-a',
      name: 'Alpha Guide',
      sourceName: 'Guide',
    }]);
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
    list.handleAction('select');
    const input = container.querySelector<HTMLInputElement>('.epg-mapping-search')!;
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await waitForEpgSearch();

    document.dispatchEvent(new CustomEvent('keyboardStateChange', {
      detail: { visibility: true },
    }));
    const candidate = container.querySelector<HTMLElement>('[data-epg-position="1"]')!;
    hover(candidate);
    expect(candidate.classList).not.toContain('focused');
    expect(candidate.classList).toContain('pointer-hovered');
    expect(document.activeElement).toBe(input);
    candidate.dispatchEvent(new CustomEvent('nav:unhover', { bubbles: true }));
    expect(candidate.classList).not.toContain('pointer-hovered');
    list.render();

    expect(document.activeElement).toBe(input);
  });

  it('focuses the EPG search when Magic Remote OK clicks its wrapper', async () => {
    epgMock.getLocalMappingCandidates.mockReturnValue([{
      id: 'source::guide-a',
      channelId: 'guide-a',
      name: 'Alpha Guide',
      sourceName: 'Guide',
    }]);
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
    list.handleAction('select');
    await waitForEpgSearch();
    const candidate = container.querySelector<HTMLElement>('[data-epg-position="1"]')!;
    candidate.focus();
    expect(document.activeElement).toBe(candidate);

    container.querySelector<HTMLElement>('.epg-mapping-search-wrap')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(document.activeElement)
      .toBe(container.querySelector<HTMLInputElement>('.epg-mapping-search'));
  });

  it('refreshes an open picker when the EPG catalog finishes loading', async () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
    list.handleAction('select');
    await waitForEpgSearch();
    expect(container.querySelectorAll('[data-epg-position]')).toHaveLength(1);

    epgMock.getLocalMappingCandidates.mockReturnValue([{
      id: 'source::guide-a',
      channelId: 'guide-a',
      name: 'Alpha Guide',
      sourceName: 'Guide',
    }]);
    epgMock.mappingRevision++;
    list.render();
    await waitForEpgSearch();

    expect(container.querySelector('[data-epg-channel="source::guide-a"]')).not.toBeNull();
  });

  it('virtualizes the complete EPG catalog and moves D-pad focus beyond the first window',
    async () => {
      epgMock.getLocalMappingCandidates.mockReturnValue(Array.from({ length: 120 }, (_, index) => ({
        id: `source::guide-${String(index)}`,
        channelId: `guide-${String(index)}`,
        name: `Guide ${String(index).padStart(3, '0')}`,
        sourceName: 'Guide',
      })));
      enterEdit();
      hover(channelItems()[0]);
      list.handleAction('select');
      hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
      list.handleAction('select');
      await waitForEpgSearch();

      expect(container.querySelectorAll('[data-epg-position]').length).toBeLessThan(20);
      expect(container.querySelector<HTMLElement>('.epg-mapping-spacer')?.style.height)
        .toBe(`${String(121 * 72)}px`);

      const input = container.querySelector<HTMLInputElement>('.epg-mapping-search')!;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(document.activeElement).toBe(
        container.querySelector('[data-epg-position="0"]'),
      );
      for (let index = 0; index < 80; index++) list.handleAction('down');

      expect(container.querySelector('[data-epg-position="80"]')).not.toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector('[data-epg-position="80"]'),
      );
      expect(container.querySelector('.epg-mapping-list')?.scrollTop).toBeGreaterThan(0);
    });

  it('keeps the EPG list where the app scrolled it when D-pad focus lands on an option',
    async () => {
      epgMock.getLocalMappingCandidates.mockReturnValue(Array.from({ length: 120 }, (_, index) => ({
        id: `source::guide-${String(index)}`,
        channelId: `guide-${String(index)}`,
        name: `Guide ${String(index).padStart(3, '0')}`,
        sourceName: 'Guide',
      })));
      enterEdit();
      hover(channelItems()[0]);
      list.handleAction('select');
      hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
      list.handleAction('select');
      await waitForEpgSearch();
      container.querySelector<HTMLInputElement>('.epg-mapping-search')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));

      // An engine without `preventScroll` (Chromium 53) scrolls on focus.
      const nativeFocus = HTMLElement.prototype.focus;
      const focus = vi.spyOn(HTMLElement.prototype, 'focus')
        .mockImplementation(function (this: HTMLElement) {
          nativeFocus.call(this);
          const mapping = this.closest<HTMLElement>('.epg-mapping-list');
          if (mapping) mapping.scrollTop += 500;
        });
      try {
        for (let index = 0; index < 3; index++) list.handleAction('down');
        expect(document.activeElement).toBe(
          container.querySelector('[data-epg-position="3"]'),
        );
        expect(container.querySelector('.epg-mapping-list')?.scrollTop).toBe(0);
      } finally {
        focus.mockRestore();
      }
    });

  it('blue renames the focused channel and an empty value restores the source name', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    list.handleAction('blue');
    const input = container.querySelector<HTMLInputElement>('.edit-text-input');
    expect(input).not.toBeNull();
    input!.value = 'Alpha Two';
    list.handleAction('select');
    expect(names()[0]).toBe('Alpha Two');
    expect(data.raw[0].sourceName).toBe('Alpha');

    hover(channelItems()[0]);
    list.handleAction('blue');
    container.querySelector<HTMLInputElement>('.edit-text-input')!.value = '';
    list.handleAction('select');
    expect(names()[0]).toBe('Alpha');
    expect(data.raw[0].sourceName).toBeUndefined();
  });

  it('does not commit a rename when the Magic Remote clicks inside the input', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    list.handleAction('blue');
    const input = container.querySelector<HTMLInputElement>('.edit-text-input')!;
    input.value = 'Alpha Two';

    input.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(container.querySelector('.edit-text-input')).toBe(input);
    expect(data.raw[0].sourceName).toBeUndefined();
  });

  it('commits a rename when Enter originates from the focused input', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    list.handleAction('blue');
    const input = container.querySelector<HTMLInputElement>('.edit-text-input')!;
    input.value = 'Alpha Two';

    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter',
      keyCode: 13,
      bubbles: true,
    }));

    expect(container.querySelector('.edit-text-input')).toBeNull();
    expect(names()[0]).toBe('Alpha Two');
  });

  describe('a prompt taking the keys', () => {
    let promptRoot: HTMLElement;
    let prompt: ReturnType<typeof Focus.register>;

    // Typing leaves the caret after the text, as a keyboard does.
    function type(input: HTMLInputElement, text: string): void {
      input.value = text;
      input.setSelectionRange(text.length, text.length);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    beforeEach(() => {
      promptRoot = document.createElement('div');
      promptRoot.innerHTML = '<button data-key="ok" data-focusable>OK</button>';
      document.body.appendChild(promptRoot);
      prompt = Focus.register({ id: scopeId('test.prompt'), root: promptRoot, restrict: 'self-only' });
    });

    afterEach(() => {
      prompt.dispose();
      promptRoot.remove();
    });

    it('drops the rename caret, and the list gives it back once the prompt closes', () => {
      enterEdit();
      hover(channelItems()[0]);
      list.handleAction('select');
      list.handleAction('blue');
      const input = container.querySelector<HTMLInputElement>('.edit-text-input')!;
      expect(document.activeElement).toBe(input);
      expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
      type(input, 'Fo');

      Focus.push(prompt);
      Focus.flush();
      expect(document.activeElement).not.toBe(input);
      list.render();
      expect(document.activeElement).not.toBe(input);

      Focus.pop(prompt);
      Focus.flush();
      const restored = container.querySelector<HTMLInputElement>('.edit-text-input')!;
      expect(document.activeElement).toBe(restored);
      expect(restored.value).toBe('Fo');
      expect([restored.selectionStart, restored.selectionEnd]).toEqual([2, 2]);
    });

    it('drops the caret in the EPG mapping search', async () => {
      epgMock.getLocalMappingCandidates.mockReturnValue([]);
      enterEdit();
      hover(channelItems()[0]);
      list.handleAction('select');
      hover(container.querySelector<HTMLElement>('[data-epg-action]')!);
      list.handleAction('select');
      await waitForEpgSearch();
      const input = container.querySelector<HTMLInputElement>('.epg-mapping-search')!;
      expect(document.activeElement).toBe(input);
      type(input, 'l1');
      await waitForEpgSearch();

      Focus.push(prompt);
      Focus.flush();
      expect(document.activeElement).not.toBe(input);
      list.render();
      expect(document.activeElement).not.toBe(input);

      Focus.pop(prompt);
      Focus.flush();
      const restored = container.querySelector<HTMLInputElement>('.epg-mapping-search')!;
      expect(document.activeElement).toBe(restored);
      expect(restored.value).toBe('l1');
      expect([restored.selectionStart, restored.selectionEnd]).toEqual([2, 2]);
    });
    it('drops a Tidy up plan that finishes under a prompt, and plans again on the next press', async () => {
      data.raw[0].name = 'Alpha HD';
      try {
        playlistMock.applyCustomization();
        enterEdit();
        const tidy = container.querySelector<HTMLElement>('[data-tidy-action]')!;
        hover(tidy);
        list.handleAction('select');
        Focus.push(prompt);
        Focus.flush();
        await vi.waitFor(() => {
          expect(container.querySelector('[data-tidy-action]')?.textContent).toContain('Tidy up channels');
        });
        Focus.pop(prompt);
        Focus.flush();
        list.render();
        await Promise.resolve();
        expect(document.querySelector('.suggestion-review:not(.hidden)')).toBeNull();

        hover(container.querySelector<HTMLElement>('[data-tidy-action]')!);
        list.handleAction('select');
        await vi.waitFor(() => {
          expect(document.querySelector('.suggestion-review:not(.hidden) .suggestion-review-name')?.textContent)
            .toBe('Alpha HD');
        });
        list.handleAction('yellow');
      } finally {
        data.raw[0].name = 'Alpha';
        document.querySelector('.suggestion-review')?.remove();
      }
    });
  });

  it('back cancels an open rename without changing the name', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    list.handleAction('blue');
    container.querySelector<HTMLInputElement>('.edit-text-input')!.value = 'Nope';
    expect(list.handleBack()).toBe(true);
    expect(names()[0]).toBe('Alpha');
    expect(list.isEditing).toBe(true);
  });

  it('red moves the focused channel into an existing group', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    list.handleAction('red');
    const options = Array.from(container.querySelectorAll<HTMLElement>('.group-picker-option'));
    const sports = options.find(el => el.dataset.groupChoice === 'Sports');
    expect(sports).toBeDefined();
    hover(sports!);
    list.handleAction('select');
    expect(data.raw[0].group).toBe('Sports');
    expect(data.raw[0].sourceGroup).toBe('News');
  });

  describe('group picker d-pad trap', () => {
    // jsdom has no layout, so place the channels explicitly: without a trap,
    // a move off the picker's edge scores a channel behind it.
    const stub = (el: HTMLElement, y: number): void => {
      el.getBoundingClientRect = () =>
        ({ left: 0, top: y, width: 100, height: 40, right: 100, bottom: y + 40,
          x: 0, y, toJSON() {} }) as DOMRect;
    };
    const openPicker = (channelTop: number): HTMLElement[] => {
      enterEdit();
      hover(channelItems()[0]);
      list.handleAction('select');
      list.handleAction('red');
      channelItems().forEach((el, i) => stub(el, channelTop + i * 40));
      const options = Array.from(container.querySelectorAll<HTMLElement>('.group-picker-option'));
      options.forEach((el, i) => stub(el, 400 + i * 40));
      return options;
    };

    it('keeps up from the first option in the picker', () => {
      const options = openPicker(0);
      hover(options[0]);
      list.handleAction('up');
      list.handleAction('select');
      expect(container.querySelector('.group-picker')).toBeNull();
    });

    it('keeps down from the last option in the picker', () => {
      const options = openPicker(1000);
      hover(options[options.length - 1]);
      list.handleAction('down');
      list.handleAction('select');
      expect(container.querySelector('.group-picker .edit-text-input')).not.toBeNull();
    });
  });

  it('keeps the focused group picker option across a re-render', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    list.handleAction('red');
    const sports = Array.from(container.querySelectorAll<HTMLElement>('.group-picker-option'))
      .find(el => el.dataset.groupChoice === 'Sports');
    hover(sports!);

    list.render();
    list.handleAction('select');

    expect(data.raw[0].group).toBe('Sports');
  });

  it('red can create a new group for the focused channel', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    list.handleAction('red');
    const newOption = Array.from(container.querySelectorAll<HTMLElement>('.group-picker-option'))
      .find(el => el.dataset.groupChoice === 'new');
    hover(newOption!);
    list.handleAction('select');
    container.querySelector<HTMLInputElement>('.edit-text-input')!.value = 'Custom';
    list.handleAction('select');
    expect(data.raw[0].group).toBe('Custom');
    expect(ChannelCustomizationService.customGroups).toEqual(['Custom']);
    expect(container.querySelector('.group-picker')).toBeNull();
  });

  it('rings only the new-group field while it is open', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    list.handleAction('red');
    hover(Array.from(container.querySelectorAll<HTMLElement>('.group-picker-option'))
      .find(el => el.dataset.groupChoice === 'new')!);
    list.handleAction('select');
    Focus.flush();
    const input = container.querySelector('.edit-text-input');
    expect(Array.from(container.querySelectorAll('.focused'))).toEqual([input]);
  });

  describe('D-pad lines', () => {
    const place = (el: Element, left: number, top: number, width: number, height: number): void => {
      (el as HTMLElement).getBoundingClientRect = () => ({
        x: left, y: top, left, top, right: left + width, bottom: top + height, width, height,
        toJSON: () => ({}),
      });
    };
    const focusedKey = (): string | undefined => {
      Focus.flush();
      return container.querySelector<HTMLElement>('.focused')?.dataset.key;
    };
    // jsdom has no layout: rows fill the list, and the footer covers its
    // bottom from y 200, over the third row.
    const layout = (): void => {
      const main = container.querySelector<HTMLElement>('.channel-main')!;
      place(main, 380, 0, 1400, 300);
      Object.defineProperty(main, 'clientHeight', { configurable: true, value: 300 });
      channelItems().forEach((item, i) => place(item, 400, i * 88, 1360, 84));
      place(container.querySelector('.edit-hints')!, 380, 200, 1400, 100);
      Array.from(container.querySelectorAll('.edit-hints [data-focusable]'))
        .forEach((el, i) => place(el, 400 + i * 150, 230, 120, 40));
    };

    it('keeps Right on a channel row instead of jumping to the footer', () => {
      enterEdit();
      layout();
      hover(channelItems()[1]);
      list.handleAction('right');
      expect(focusedKey()).toBe('ch:1');
    });

    it('keeps Right on Done instead of jumping up to a row', () => {
      data.favorites = data.channels.map(channelKey);
      list.render();
      hover(container.querySelector<HTMLElement>('[data-group="builtin:favorites"]')!);
      list.handleAction('select');
      hover(container.querySelector<HTMLElement>('[data-favorite-manage]')!);
      list.handleAction('select');
      layout();
      hover(container.querySelector<HTMLElement>('[data-favorite-action="yellow"]')!);
      list.handleAction('right');
      expect(focusedKey()).toBe('favorite:yellow');
    });

    it('scrolls a row the footer covers into view', async () => {
      enterEdit();
      layout();
      hover(channelItems()[1]);
      list.handleAction('down');
      expect(focusedKey()).toBe('ch:2');
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const virtualizer = (list as unknown as { channelVirtualizer: { scrollOffset: number } })
        .channelVirtualizer;
      expect(virtualizer.scrollOffset).toBe(3 * 88 - 200);
    });

    it('scrolls a remembered row the footer covers when Right enters from a group', () => {
      enterEdit();
      layout();
      hover(channelItems()[2]);
      const group = container.querySelector<HTMLElement>('.group-item[data-group="builtin:all"]')!;
      place(group, 0, 0, 300, 60);
      hover(group);
      list.handleAction('right');
      expect(focusedKey()).toBe('ch:2');
      const virtualizer = (list as unknown as { channelVirtualizer: { scrollOffset: number } })
        .channelVirtualizer;
      expect(virtualizer.scrollOffset).toBe(3 * 88 - 200);
    });

    it('accounts for the footer when render ensures a focused row is visible', () => {
      enterEdit();
      layout();
      hover(channelItems()[2]);
      list.render(true);
      const virtualizer = (list as unknown as { channelVirtualizer: { scrollOffset: number } })
        .channelVirtualizer;
      expect(virtualizer.scrollOffset).toBe(3 * 88 - 200);
    });
  });

  it('keeps new-group input open when its name already exists', () => {
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    list.handleAction('red');
    expect(list.focusScope.surface).toBe('live.channels:group-picker');
    const newOption = Array.from(container.querySelectorAll<HTMLElement>('.group-picker-option'))
      .find(el => el.dataset.groupChoice === 'new');
    hover(newOption!);
    list.handleAction('select');
    expect(list.focusScope.surface).toBe('live.channels:new-group');
    container.querySelector<HTMLInputElement>('.edit-text-input')!.value = 'sports';

    list.handleAction('select');

    expect(container.querySelector('.edit-text-input')).not.toBeNull();
    expect(data.raw[0].group).toBe('News');
    expect(toastMock.showToast).toHaveBeenLastCalledWith(
      'A group with that name already exists.',
    );
  });

  it('the source-group option clears a group override', () => {
    ChannelCustomizationService.setGroup(channelKey(data.raw[0]), 'Custom');
    playlistMock.applyCustomization();
    enterEdit();
    hover(channelItems()[0]);
    list.handleAction('select');
    list.handleAction('red');
    const source = Array.from(container.querySelectorAll<HTMLElement>('.group-picker-option'))
      .find(el => el.dataset.groupChoice === 'source');
    hover(source!);
    list.handleAction('select');
    expect(data.raw[0].group).toBe('News');
    expect(data.raw[0].sourceGroup).toBeUndefined();
  });

  it('reorders a grabbed source group', () => {
    enterEdit();
    const sports = Array.from(container.querySelectorAll<HTMLElement>('.group-item'))
      .find(el => el.dataset.group === 'source:Sports');
    hover(sports!);
    list.handleAction('select');
    list.handleAction('up');
    const groups = Array.from(container.querySelectorAll<HTMLElement>('.group-item'))
      .map(el => el.dataset.group);
    expect(groups.slice(-2)).toEqual(['source:Sports', 'source:News']);
  });

  it('preserves other playlists groups when reordering within one playlist', () => {
    data.raw[0].playlistIds = ['a'];
    data.raw[1].playlistIds = ['b'];
    data.raw[2].playlistIds = ['a'];
    data.raw[2].group = 'Movies';
    playlistMock.playlistTabs = [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
    ];
    list.render();
    const playlistA = container.querySelector<HTMLElement>('[data-playlist="a"]')!;
    hover(playlistA);
    list.handleAction('select');
    enterEdit();
    const news = Array.from(container.querySelectorAll<HTMLElement>('.group-item'))
      .find(el => el.dataset.group === 'source:News');
    hover(news!);
    list.handleAction('select');

    list.handleAction('down');

    expect(playlistMock.getGroupsForPlaylist()).toEqual(['Sports', 'Movies', 'News']);
  });

  it('renames a source group without changing its channels', () => {
    enterEdit();
    const news = Array.from(container.querySelectorAll<HTMLElement>('.group-item'))
      .find(el => el.dataset.group === 'source:News');
    hover(news!);
    list.handleAction('select');
    list.handleAction('blue');
    container.querySelector<HTMLInputElement>('.edit-text-input')!.value = 'Headlines';
    list.handleAction('select');
    expect(data.raw[0].group).toBe('Headlines');
    expect(data.raw[0].sourceGroup).toBe('News');
    expect(ChannelCustomizationService.groupLabel('News')).toBe('Headlines');
  });

  it('keeps the stable key when renaming an empty custom group again', () => {
    ChannelCustomizationService.addCustomGroup('Custom');
    ChannelCustomizationService.renameGroup('Custom', 'Renamed');
    playlistMock.applyCustomization();
    list.render();
    enterEdit();
    const renamed = Array.from(container.querySelectorAll<HTMLElement>('.group-item'))
      .find(el => el.dataset.group === 'source:Renamed');
    hover(renamed!);
    list.handleAction('select');
    list.handleAction('blue');
    container.querySelector<HTMLInputElement>('.edit-text-input')!.value = 'Again';

    list.handleAction('select');

    expect(ChannelCustomizationService.groupLabel('Custom')).toBe('Again');
    expect(ChannelCustomizationService.groupLabel('Renamed')).toBe('Renamed');
  });

  it('keeps group rename open when the name belongs to another group', () => {
    enterEdit();
    const news = Array.from(container.querySelectorAll<HTMLElement>('.group-item'))
      .find(el => el.dataset.group === 'source:News');
    hover(news!);
    list.handleAction('select');
    list.handleAction('blue');
    container.querySelector<HTMLInputElement>('.edit-text-input')!.value = 'Sports';

    list.handleAction('select');

    expect(container.querySelector('.edit-text-input')).not.toBeNull();
    expect(data.raw[0].group).toBe('News');
    expect(toastMock.showToast).toHaveBeenLastCalledWith(
      'A group with that name already exists.',
    );
  });

  it('rejects a group name used only by another playlist', () => {
    data.raw[0].playlistIds = ['a'];
    data.raw[1].playlistIds = ['b'];
    data.raw[2].playlistIds = ['a'];
    playlistMock.playlistTabs = [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
    ];
    list.render();
    const playlistA = container.querySelector<HTMLElement>('[data-playlist="a"]')!;
    hover(playlistA);
    list.handleAction('select');
    enterEdit();
    const news = Array.from(container.querySelectorAll<HTMLElement>('.group-item'))
      .find(el => el.dataset.group === 'source:News');
    hover(news!);
    list.handleAction('select');
    list.handleAction('blue');
    container.querySelector<HTMLInputElement>('.edit-text-input')!.value = 'Sports';

    list.handleAction('select');

    expect(container.querySelector('.edit-text-input')).not.toBeNull();
    expect(data.raw[0].group).toBe('News');
  });

  it('falls back to All when the active group is renamed', () => {
    list.render();
    const news = Array.from(container.querySelectorAll<HTMLElement>('.group-item'))
      .find(el => el.dataset.group === 'source:News');
    hover(news!);
    list.handleAction('select');
    enterEdit();
    const selectedNews = Array.from(container.querySelectorAll<HTMLElement>('.group-item'))
      .find(el => el.dataset.group === 'source:News');
    hover(selectedNews!);
    list.handleAction('select');
    list.handleAction('blue');
    container.querySelector<HTMLInputElement>('.edit-text-input')!.value = 'Headlines';

    list.handleAction('select');

    expect(container.querySelector<HTMLElement>('.group-item.active')?.dataset.group)
      .toBe('builtin:all');
    expect(names()).toEqual(['Alpha', 'Bravo', 'Charlie']);
  });

  it('green hides a source group', () => {
    enterEdit();
    const news = Array.from(container.querySelectorAll<HTMLElement>('.group-item'))
      .find(el => el.dataset.group === 'source:News');
    hover(news!);
    list.handleAction('select');
    list.handleAction('green');
    expect(ChannelCustomizationService.isGroupHidden('News')).toBe(true);
    list.handleAction('yellow');
    expect(names()).toEqual(['Bravo']);
  });
});
