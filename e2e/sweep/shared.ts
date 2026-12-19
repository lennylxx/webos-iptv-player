import { expect, enterTab, liveLoaded, NOW, startClock, type Page } from '../helpers';
import type { SurfaceId } from '../../src/navigation/scope-ids';
import type { Channel } from '../../src/types';
import { channelKey as channelKeyOf } from '../../src/utils/channel-identity';
import { channelPlaylist, guide } from '../fixtures/live';
import type { Direction } from '../navigation-helpers';

export interface Box { top: number; bottom: number; left: number; right: number }

export interface Item {
  id: string; label: string; box: Box; column: string; group: string;
  // Why it is not on screen; empty when it is.
  hidden: string;
  // Its nearest nav container, and whether SpatialNav could move to it
  // (laid out and visible, if maybe scrolled away or covered).
  container: string; navigable: boolean;
  // What it belongs to, by the screen's `tags`.
  tag: string;
}

export interface Focus {
  kind: 'item' | 'tab' | 'none' | 'other';
  item: Item | null;
  owner: string;
}

export interface ProbeScreen {
  root: string; focusables: string; columns: Array<[string, string]>;
  // A surface that paints its own cells (the guide's timeline): `cells` are
  // its pooled cell nodes, named by their text, or by the `cellRow` beside
  // them when empty; `ring` is the one element that rings the focused cell;
  // and the pointer reaches a cell by moving over `surface`.
  cells?: string; cellRow?: string; ring?: string; surface?: string;
  // [selector, attribute]: the attribute of the first ancestor-or-self an
  // element has matching the selector, tried in order, is its tag.
  tags: Array<[string, string]>;
  // Hosted inside the tab bar: match ownership by scope id rather than DOM
  // containment, and allow closedBy to return focus to the bar.
  inTabBar?: boolean;
  scope?: string;
}

export interface Probe {
  scan(s: ProbeScreen): Item[];
  focus(s: ProbeScreen): Focus;
  after(s: ProbeScreen, from: string): Promise<{ focus: Focus; from: Box | null }>;
  place(s: ProbeScreen, id: string, other: string | null): Promise<string>;
  // Notes where every scroller in the screen is, for place to go back to.
  home(s: ProbeScreen): void;
}

export type ProbeWindow = Window & { __navProbe: Probe };

export interface Cross {
  from: string; direction: Direction; to: string; why: string;
  // The target must share the source's tag, when the source has one.
  sameTag?: boolean;
  // Only from the end of the source's line: nothing navigable that way in
  // its own nav container.
  fromEdge?: boolean;
}

export interface Screen extends ProbeScreen {
  name: string;
  // The scope that owns the keys once `open` shows the screen.
  scope: SurfaceId;
  // Seeds more than the shared accounts, after them.
  seed?(page: Page): Promise<void>;
  open(page: Page): Promise<void>;
  // Side-by-side columns, where Left and Right legitimately change line.
  cross: Cross[];
  // Rules of the screen's own, checked in a test of their own.
  check?(page: Page): Promise<void>;
  // D explores what keys scroll into view too, once nothing on screen at the
  // start has keys left: a key leads off screen before the way back.
  followScroll?: boolean;
  // Hover previews a control but cannot set the starting point of a key move.
  placeByKeys?: boolean;
  // Keys that close the screen by design (the player menu), and how to tell
  // it closed; after one does, `open` shows it again. A key that leaves the
  // screen open but loses focus is still judged.
  closedBy?: { keys: Direction[]; closed(page: Page): Promise<boolean> };
}

export const probeOf = (s: Screen): ProbeScreen => ({
  root: s.root, focusables: s.focusables, columns: s.columns, tags: s.tags,
  cells: s.cells, cellRow: s.cellRow, ring: s.ring, surface: s.surface,
  inTabBar: s.inTabBar, scope: s.scope,
});

export const readFocus = (page: Page, s: Screen) =>
  page.evaluate((p) => (window as unknown as ProbeWindow).__navProbe.focus(p), probeOf(s));

// Wait until the screen owns the keys with a ring, spending the first key on
// showing a ring a pointer tab click deferred.
export async function ownKeys(page: Page, s: Screen): Promise<void> {
  await expect.poll(async () => (await readFocus(page, s)).kind !== 'other', { timeout: 10_000 }).toBe(true);
  const deferred = await page.evaluate(() => document.querySelector('[data-ring-owner]')?.getAttribute('data-ring-owner'));
  const first = await readFocus(page, s);
  if (deferred === 'deferred' || first.kind !== 'item') await page.keyboard.press('ArrowDown');
  await expect.poll(async () => (await readFocus(page, s)).kind, { timeout: 5000 }).toBe('item');
}

// Once `open` is done, the screen's scope, in its mode, owns the keys.
export async function opened(page: Page, s: Screen): Promise<void> {
  await s.open(page);
  await ownKeys(page, s);
  // The mode's mark lands with the ring's next sync, maybe after the ring.
  await expect.poll(async () => (await readFocus(page, s)).owner, { message: `${s.name} is owned by its scope`, timeout: 2000 })
    .toBe(s.scope);
}

export async function openTab(page: Page, section: 'epg' | 'settings' | 'movies' | 'series' | 'search'): Promise<void> {
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, section);
}

export const channelKey = (url: string): string => channelKeyOf({ url } as Channel);

// M3U playlists in place of the Xtream account, each the first `per` of the
// shared channels, and the shared guide as a manual source.
export async function seedM3u(page: Page, playlists: number, per: number): Promise<void> {
  const playlist = channelPlaylist(per, { name: (i) => `${i % 20 === 1 ? 'One' : 'Ch'} ${i}` });
  await page.route('**/list*.m3u', (r) => r.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: playlist }));
  const xmltv = guide(12, { title: (c, i) => `${i % 4 ? 'Show' : 'One'} ${c}-${i}` });
  await page.route('**/guide.xml', (r) => r.fulfill({ status: 200, contentType: 'application/xml', body: xmltv }));
  await page.addInitScript((n) => {
    localStorage.setItem('iptv_playlists', JSON.stringify(Array.from({ length: n }, (_, i) =>
      ({ id: `p${i + 1}`, name: `List ${i + 1}`, url: `http://host/list${i + 1}.m3u` }))));
    localStorage.setItem('iptv_manual_epg_sources', JSON.stringify([{ url: 'http://host/guide.xml', playlistIds: [] }]));
  }, playlists);
}

export const CONFIRMATION: Omit<Screen, 'name' | 'open' | 'scope'> = {
  root: '.confirmation-prompt',
  focusables: '[data-focusable]',
  columns: [],
  tags: [],
  cross: [],
};

export async function confirmationShown(page: Page): Promise<void> {
  await expect(page.locator('.confirmation-prompt [data-confirm-action="confirm"]')).toBeEnabled();
  await page.mouse.move(1, 1);
  await expect(page.locator('.confirmation-prompt .focused')).toHaveCount(1);
}

const HALF_HOUR = 30 * 60 * 1000;
const GUIDE_START = NOW.getTime() - 4 * HALF_HOUR;
// Channel 1's third programme, aired and half watched.
export const REPLAY_START = GUIDE_START + 2 * HALF_HOUR;
export const REPLAY_TITLE = 'Rewind';

// The shared channels with catch-up, and progress part way through channel
// 1's aired programme, so selecting it asks to resume.
export async function seedReplay(page: Page): Promise<void> {
  await startClock(page);
  const playlist = channelPlaylist(200, { name: (i) => `${i % 20 === 1 ? 'One' : 'Ch'} ${i}`, catchup: true });
  await page.route('**/get.php*', (r) => r.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: playlist }));
  const xmltv = guide(12, {
    start: GUIDE_START,
    title: (c, i) => (c === 1 && i === 2 ? REPLAY_TITLE : `${i % 4 ? 'Show' : 'One'} ${c}-${i}`),
  });
  await page.route('**/xmltv.php*', (r) => r.fulfill({ status: 200, contentType: 'application/xml', body: xmltv }));
  const key = channelKey('http://host/1.m3u8');
  const progress = {
    [`${key}|${REPLAY_START}`]: {
      channelKey: key, progStart: REPLAY_START, progEnd: REPLAY_START + HALF_HOUR,
      position: 600, duration: 1800, updatedAt: REPLAY_START, completed: false,
      expiresAt: REPLAY_START + 7 * 86400 * 1000,
    },
  };
  await page.addInitScript((p) => localStorage.setItem('iptv_catchup_progress', JSON.stringify(p)), progress);
}

export const RESUME_PROMPT: Omit<Screen, 'name' | 'open' | 'scope'> = {
  root: '.catchup-resume-prompt:not(.hidden)',
  focusables: '.catchup-resume-btn',
  columns: [],
  tags: [],
  cross: [],
  seed: seedReplay,
};
