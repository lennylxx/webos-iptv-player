import { afterEach, expect, it, vi } from 'vitest';
import { ROUTES } from '../../shared/routes.ts';
import { isolateProfileSync } from './tv-profiles.ts';

afterEach(() => vi.unstubAllGlobals());

it('keeps device uploads and phone state out of the profile without blocking the fixture server', async () => {
  const original = vi.fn(async () => new Response('fixture'));
  class Storage extends Map<string, string> {
    setItem(key: string, value: string) { this.set(key, value); }
  }
  const store = new Storage();
  store.setItem('iptv_playlists', 'fixture');
  vi.stubGlobal('Storage', Storage);
  vi.stubGlobal('localStorage', store);
  vi.stubGlobal('fetch', original);
  vi.stubGlobal('location', new URL('file:///app/index.html'));
  isolateProfileSync(ROUTES);
  store.setItem('iptv_playlists', 'preset');
  store.setItem('other', 'new');
  expect(store.get('iptv_playlists')).toBe('fixture');
  expect(store.get('other')).toBe('new');
  for (const path of [ROUTES.uploads, ROUTES.setupActions, ROUTES.companionRequests]) {
    expect(await (await fetch(`http://127.0.0.1:8080${path}`)).json()).toEqual([]);
  }
  expect((await fetch(`http://127.0.0.1:8080${ROUTES.setupState}`, { method: 'PUT' })).ok).toBe(true);
  expect(original).not.toHaveBeenCalled();
  expect(await (await fetch(`http://host${ROUTES.uploads}`)).text()).toBe('fixture');
  expect(original).toHaveBeenCalledOnce();
});
