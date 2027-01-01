import { test, expect, routeLiveManifest, NOW, startClock, runTimers, type Page, type RingAuditApi } from './helpers';
import { E2E_ENV } from '../playwright.config';
import { seedXtream } from './fixtures/xtream';
import { channelPlaylist, guide } from './fixtures/live';
import { KEYS, SURFACE_IDS, type Gap } from './navigation-helpers';
import type { SurfaceId } from '../src/navigation/scope-ids';
import {
  type Need, type Surface, HALF_HOUR, GUIDE_START, CATCHUP_PROGRAMMES, GUIDE_CHANNELS,
  REMOTE_KEYS, channelKey, channelUrl, pressRemote,
} from './fuzz/shared';
import { tabbarFuzzSurfaces } from './fuzz/tabbar';
import { liveFuzzSurfaces } from './fuzz/live';
import { guideFuzzSurfaces } from './fuzz/guide';
import { catalogFuzzSurfaces } from './fuzz/catalog';
import { searchFuzzSurfaces } from './fuzz/search';
import { playerFuzzSurfaces } from './fuzz/player';
import { settingsFuzzSurfaces } from './fuzz/settings';
import { parentalFuzzSurfaces } from './fuzz/parental';
import { reminderFuzzSurfaces } from './fuzz/reminders';

// A seeded random walk of D-pad keys, pointer moves and clicks, and wheel
// steps across every section, checking the focus invariants after each step.
//
//   FOCUS_FUZZ_SEED=7,8       seeds to run (default: DEFAULT_SEEDS, SURFACE_SEEDS)
//   FOCUS_FUZZ_STEPS=500      steps per seed (default: DEFAULT_STEPS)
//   FOCUS_FUZZ_SURFACE=a,b    families to run, `walk` for the plain walk (default: all)
//   FOCUS_FUZZ_CONTINUE=1     keep walking after a violation, reporting each kind once
//   FOCUS_FUZZ_REPLAY='[…]'   replay a recorded step list instead of a seed; it
//                             takes its setup from the first FOCUS_FUZZ_SURFACE
//                             family and FOCUS_FUZZ_SEED
//
// Each surface family (defined by scope under e2e/fuzz/) keeps the walk on
// one screen: it adds the data that screen needs, re-enters it with a scripted
// step whenever the walk leaves (Back first from where the tab bar is gone),
// mostly turns Back into arrows, never clicks the tab bar, and never activates
// what its `avoid` lists. A prompt the walk dismisses simply opens again.
//
// A failure prints the seed and the step log; its JSON steps replay verbatim.
// Timing makes it too noisy for CI, so only `npm run test:fuzz` runs the
// walks; CI runs only the check that every focus scope is fuzzed or a gap.

const DEFAULT_SEEDS = [1, 2, 3, 6, 7];
const DEFAULT_DETAIL_SEEDS = [1, 2, 3, 4];
const SURFACE_SEEDS = [1, 2];
const DEFAULT_STEPS = 80;
const LIVENESS_EVERY = 20;
const MAX_PLAYER_STEPS = 4;
// An enter that keeps missing its surface is a broken harness, not a walk.
const MAX_ENTER_MISSES = 3;

// Tests that fail on a confirmed app bug, by title, with the finding that
// blocks them. The change that fixes a bug clears its entries here.
const KNOWN_FAILING: Record<string, string> = {};

// Surfaces no family enters: a `todo` a family should cover, or covered
// `elsewhere`.
const FUZZ_GAPS: Partial<Record<SurfaceId, Gap>> = {
  'tabbar:tabs': { elsewhere: 'e2e/tab-bar.spec.ts walks it' },
  'player.menu:phone': { elsewhere: 'needs a faked bundled service; e2e/phone-remote.spec.ts walks its one row and Back' },
};

type SurfaceName = string;

type Step =
  | { kind: 'key'; key: string }
  | { kind: 'type'; text: string }
  | { kind: 'fill'; text: string }
  | { kind: 'move' | 'click'; x: number; y: number; target: string }
  | { kind: 'wheel'; x: number; y: number; dy: number; target: string }
  | { kind: 'enter'; surface: SurfaceName; variant?: string };

type SurfaceState = 'present' | 'closed' | 'away';

interface Candidate { x: number; y: number; target: string; focusable: boolean; tabBar: boolean; safe: boolean }

interface RingInfo { desc: string; inOwner: boolean; hoverLit: boolean; clipped: string }

interface Probe {
  audit: string | null;
  shown: string[];
  owner: string;
  ownerMark: string | null;
  scope: string | null;
  unresolved: boolean;
  ownerRingless: boolean;
  modal: boolean;
  keyboard: boolean;
  rings: RingInfo[];
  activeTab: string;
  // A prompt's text, so Back that answers one and shows the next counts, and
  // the toasts shown, so Back that only explains why it can't leave counts too.
  modalText: string;
  toasts: number;
  inputFocused: boolean;
  focusSafe: boolean;
  underPointer: {
    desc: string; lit: boolean; inModal: boolean; inTabBar: boolean; cssHover: boolean; behindMenu: boolean; caret: boolean;
  } | null;
}

interface Finding { step: number; violation: string; state: string }

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rand: () => number, list: T[]): T {
  return list[Math.floor(rand() * list.length)];
}

// Settings saves nothing until Save, but some rows act at once: removing or
// switching off a source, clearing data or the cache, resetting, refreshing,
// running the channel health check, and the language (applied on Save, but
// never ours to change). Only these controls are safe to activate there.
// Adding sources is left out, so Save stays the only way to change the setup,
// and so are parental controls and the channel editor, which their own
// families enter.
const SETTINGS_SAFE = [
  '[data-settings-target]',
  '.toggle-group .toggle-option',
  '.dropdown:not(#app-language) .dropdown-trigger',
  '.dropdown:not(#app-language) .dropdown-option',
  '.theme-swatch',
  '.settings-input',
  '.epg-offset-step',
  '.epg-offset-value',
  '.check-xtream',
  '.xtream-live-categories',
  '#manage-reminders',
  '#cancel-settings',
];

const SURFACES: Record<SurfaceName, Surface> = {
  ...tabbarFuzzSurfaces,
  ...liveFuzzSurfaces,
  ...guideFuzzSurfaces,
  ...catalogFuzzSurfaces,
  ...searchFuzzSurfaces,
  ...playerFuzzSurfaces,
  ...settingsFuzzSurfaces,
  ...parentalFuzzSurfaces,
  ...reminderFuzzSurfaces,
};

function scopeOf(surface: Surface, variant: string | undefined): SurfaceId {
  if (typeof surface.scope === 'string') return surface.scope;
  const scope = surface.scope[variant ?? ''];
  if (!scope) throw new Error(`no scope for the ${variant ?? 'missing'} variant`);
  return scope;
}

async function seed(page: Page, needs: Need[], pseudo: boolean): Promise<void> {
  await seedXtream(page, { catalog: 'large' });
  const has = (need: Need) => needs.includes(need);
  if (has('resume')) {
    // Three seasons of eight, so seasons, their mark and a scrolling list show.
    const episodes: Record<string, unknown[]> = {};
    for (let season = 1; season <= 3; season++) {
      episodes[String(season)] = Array.from({ length: 8 }, (_, i) => ({ id: String(season * 1000 + i + 1),
        title: `Episode ${i + 1}`, season, episode_num: i + 1, container_extension: 'mp4', info: { duration_secs: 600 } }));
    }
    await page.route('**/player_api.php*action=get_series_info*', (r) => r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ info: { name: 'Series One', plot: 'A series plot.' }, episodes }),
    }));
    // More than one series, so hiding the one a detail shows leaves others.
    const series = Array.from({ length: 8 }, (_, i) => ({ series_id: 20 + i,
      name: i ? `Series ${i + 1}` : 'Series One', cover: '', category_id: '2' }));
    await page.route('**/player_api.php*', (r) => (new URL(r.request().url()).searchParams.get('action') === 'get_series'
      ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(series) })
      : r.fallback()));
    await page.addInitScript(() => {
      localStorage.setItem('iptv_resume', JSON.stringify({
        'x1|vod|10': { accountId: 'x1', kind: 'vod', itemId: '10', name: 'Movie One', poster: '', ext: 'mp4',
          position: 600, duration: 3600, updatedAt: 2 },
        'x1|episode|1001': { accountId: 'x1', kind: 'episode', itemId: '1001', name: 'Series One — S1E1', poster: '',
          ext: 'mp4', position: 100, duration: 600, updatedAt: 1, season: 1, episode: 1, categoryId: '2',
          watchlistOwner: { kind: 'series', itemId: '20', name: 'Series One', poster: '' } },
      }));
    });
  }
  if (pseudo) await page.addInitScript(() => localStorage.setItem('iptv_text_size', JSON.stringify('150')));
  if (has('second-account')) {
    await page.addInitScript(() => {
      const playlists = JSON.parse(localStorage.getItem('iptv_playlists') ?? '[]') as unknown[];
      playlists.push({ id: 'x2', name: 'Y Account', url: 'http://host.example.com:8080',
        source: 'xtream', xtream: { username: 'v', password: 'q' } });
      localStorage.setItem('iptv_playlists', JSON.stringify(playlists));
    });
  }
  if (has('live-categories')) {
    const categories = Array.from({ length: 24 }, (_, i) => ({ category_id: `c${i + 1}`, category_name: `Group ${i + 1}` }));
    await page.route('**/player_api.php*action=get_live_categories*', (r) => r.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify(categories),
    }));
  }
  if (has('watchlist')) {
    // Enough to scroll the Watchlist grid, so managing it has rows to walk.
    await page.addInitScript(() => {
      const watchlist: Record<string, unknown> = {};
      for (let i = 0; i < 14; i++) {
        watchlist[`x1|vod|w${String(i)}`] = { accountId: 'x1', kind: 'vod', itemId: `w${String(i)}`, name: `Title ${String(i)}`,
          poster: '', rating: '', categoryId: '1', containerExtension: 'mp4', addedAt: 14 - i };
      }
      localStorage.setItem('iptv_watchlist', JSON.stringify(watchlist));
    });
  }
  if (has('search-history')) {
    await page.addInitScript(() => localStorage.setItem('iptv_search_history', JSON.stringify(['ch', 'show', 'movie'])));
  }
  const now = NOW.getTime();
  const reminders: unknown[] = [];
  // Spread over three days, so the manager groups them by day.
  if (has('reminders')) {
    for (let i = 0; i < 24; i++) {
      const startMs = GUIDE_START + (8 + i * 6) * HALF_HOUR;
      reminders.push({ channelKey: channelKey(channelUrl(i % GUIDE_CHANNELS + 1)), channelName: `Ch ${i % GUIDE_CHANNELS + 1}`,
        title: `Show ${i + 1}`, startMs, stopMs: startMs + HALF_HOUR });
    }
  }
  // Fixed start times: a reload stores the same reminders again.
  if (has('due-reminders')) {
    for (let i = 0; i < 40; i++) {
      reminders.push({ channelKey: channelKey(channelUrl(i % GUIDE_CHANNELS + 1)), channelName: `Ch ${i % GUIDE_CHANNELS + 1}`,
        title: `Show ${i + 1}`, startMs: now - (i + 1) * 60_000, stopMs: now + 6 * 60 * 60 * 1000 });
    }
  }
  if (reminders.length) {
    await page.addInitScript((list) => localStorage.setItem('iptv_reminders', JSON.stringify(list)), reminders);
  }
  if (has('catchup')) {
    const progress: Record<string, unknown> = {};
    for (let c = 1; c <= GUIDE_CHANNELS; c++) {
      const key = channelKey(channelUrl(c));
      for (const i of CATCHUP_PROGRAMMES) {
        const start = GUIDE_START + i * HALF_HOUR;
        progress[`${key}|${start}`] = { channelKey: key, progStart: start, progEnd: start + HALF_HOUR,
          position: 600, duration: 1800, updatedAt: start, completed: false, expiresAt: start + 7 * 86400 * 1000 };
      }
    }
    await page.addInitScript((p) => localStorage.setItem('iptv_catchup_progress', JSON.stringify(p)), progress);
  }
  // Registered after the fixture's routes, so these win.
  const playlist = channelPlaylist(200, { catchup: has('catchup') });
  await page.route('**/get.php*', (r) => r.fulfill({
    status: 200, contentType: 'application/x-mpegurl', body: playlist,
  }));
  const xmltv = guide(GUIDE_CHANNELS, { start: GUIDE_START });
  await page.route('**/xmltv.php*', (r) => r.fulfill({ status: 200, contentType: 'application/xml', body: xmltv }));
  await routeLiveManifest(page);
  // A second Back on Live closes the app; keep the walk going and note it.
  // Each toast replaces its text, even with the same message: count those.
  await page.addInitScript(() => {
    const w = window as unknown as { __exitRequests: number; __toasts: number };
    w.__exitRequests = 0;
    w.__toasts = 0;
    window.close = () => { w.__exitRequests += 1; };
    new MutationObserver((records) => {
      for (const r of records) if (r.target instanceof Element && r.target.classList.contains('toast')) w.__toasts++;
    }).observe(document, { subtree: true, childList: true });
  });
}

// Probes until two probes a few frames apart agree, so a transition or smooth
// scroll has landed however slow the machine is; a state that never holds
// still is taken as it last stood.
async function stillState(read: () => Promise<Probe>): Promise<Probe> {
  let last = await read();
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const next = await read();
    if (JSON.stringify(next) === JSON.stringify(last)) return next;
    last = next;
  }
  return last;
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 40)));
  }));
  await page.waitForFunction(() => !(window as { __ringPending?: number }).__ringPending,
    null, { timeout: 3000 }).catch(() => undefined);
}

// Elements the pointer can sensibly aim at: on screen and not covered.
async function candidates(page: Page, avoid: string[]): Promise<Candidate[]> {
  return page.evaluate(([avoidList, settingsSafe]) => {
    const api = (window as unknown as { __ringAuditApi: RingAuditApi }).__ringAuditApi;
    const sel = '[data-focusable], [data-hover-target], .tab-bar-item, .account-avatar, .account-menu-item';
    const out: Candidate[] = [];
    for (const el of Array.from(document.querySelectorAll(sel))) {
      if (!api.visible(el)) continue;
      const r = el.getBoundingClientRect();
      const x = Math.round(Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 2));
      const y = Math.round(Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 2));
      const hit = document.elementFromPoint(x, y);
      if (!hit || !(el === hit || el.contains(hit))) continue;
      out.push({
        x, y,
        target: api.describe(el),
        focusable: el.matches('[data-focusable], [data-hover-target]'),
        tabBar: !!el.closest('.tab-bar'),
        safe: !avoidList.some((s) => el.closest(s))
          && (!el.closest('#view-settings') || settingsSafe.some((s) => el.matches(s))),
      });
    }
    return out;
  }, [avoid, SETTINGS_SAFE] as const);
}

// On the surface; or else whether its enter can start from here.
async function surfaceState(page: Page, surface: Surface): Promise<SurfaceState> {
  return page.evaluate(([shows, from]) => {
    const api = (window as unknown as { __ringAuditApi: RingAuditApi }).__ringAuditApi;
    const shown = (selector: string) => Array.from(document.querySelectorAll(selector)).some((el) => api.visible(el));
    if (shown(shows)) return 'present';
    return shown(from) ? 'closed' : 'away';
  }, [surface.shows, surface.from] as const);
}

async function probe(page: Page, input: string, pointer: { x: number; y: number } | null, avoid: string[]): Promise<Probe> {
  return page.evaluate(([inp, pt, avoidList, settingsSafe]) => {
    const api = (window as unknown as { __ringAuditApi: RingAuditApi }).__ringAuditApi;
    const report = api.inspect(inp);
    const root = document.documentElement;
    const keyboard = root.classList.contains('keyboard-nav');
    const owner = document.querySelector('[data-ring-owner]');
    const ownerMark = owner ? owner.getAttribute('data-ring-owner') : null;
    const modal = ownerMark === 'modal';
    const hoverLit = (el: Element) => !keyboard && !!owner && !owner.contains(el) && !modal
      && !!el.closest('[data-ring-hover]');

    // The area an element can paint in: the viewport cut by every clipping
    // ancestor, up to the first fixed one.
    const clipOf = (el: Element) => {
      const c = { l: 0, t: 0, r: innerWidth, b: innerHeight };
      for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
        const s = getComputedStyle(n);
        const b = n.getBoundingClientRect();
        if (s.overflowX !== 'visible') {
          c.l = Math.max(c.l, b.left + n.clientLeft);
          c.r = Math.min(c.r, b.left + n.clientLeft + n.clientWidth);
        }
        if (s.overflowY !== 'visible') {
          c.t = Math.max(c.t, b.top + n.clientTop);
          c.b = Math.min(c.b, b.top + n.clientTop + n.clientHeight);
        }
        if (s.position === 'fixed') break;
      }
      return c;
    };
    // A ring larger than its scroller only has to fill it. A scroller that is
    // itself off screen (a panel slid away) hides its ring with it.
    const clipped = (el: Element): string => {
      const r = el.getBoundingClientRect();
      const c = clipOf(el);
      if (c.r - c.l <= 0 || c.b - c.t <= 0) return '';
      const slack = 4;
      const w = Math.min(r.right, c.r) - Math.max(r.left, c.l);
      const h = Math.min(r.bottom, c.b) - Math.max(r.top, c.t);
      const needW = Math.min(r.width, Math.max(c.r - c.l, 0));
      const needH = Math.min(r.height, Math.max(c.b - c.t, 0));
      if (w < needW - slack || h < needH - slack) {
        return `rect ${[r.left, r.top, r.right, r.bottom].map(Math.round).join(',')} clip ${
          [c.l, c.t, c.r, c.b].map(Math.round).join(',')}`;
      }
      return '';
    };
    const shownStyle = (el: Element) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    };
    const lit = Array.from(document.querySelectorAll('.focused')).filter(shownStyle);
    const top = lit.filter((el) => !lit.some((other) => other !== el && el.contains(other)));
    const rings = top.map((el) => ({
      desc: api.describe(el),
      inOwner: !!owner && owner.contains(el),
      hoverLit: hoverLit(el),
      clipped: clipped(el),
    }));

    let underPointer: Probe['underPointer'] = null;
    if (pt) {
      const hit = document.elementFromPoint(pt.x, pt.y);
      const f = hit && hit.closest('[data-focusable], [data-hover-target]');
      if (f) {
        const tlSurface = f.matches('.epg-tl-surface');
        const tlCellUnder = tlSurface && Array.from(f.querySelectorAll('.tl-cell:not(.is-empty)')).some((cell) => {
          if (!api.visible(cell)) return false;
          const r = cell.getBoundingClientRect();
          return pt.x >= r.left && pt.x <= r.right && pt.y >= r.top && pt.y <= r.bottom;
        });
        const tlRing = tlCellUnder ? document.querySelector('#view-epg .epg-tl-focus.focused') : null;
        const tlRingBox = tlRing ? tlRing.getBoundingClientRect() : null;
        const tlRingLit = !!tlRingBox && tlRingBox.width > 0 && tlRingBox.height > 0
          && pt.x >= tlRingBox.left - 4 && pt.x <= tlRingBox.right + 4
          && pt.y >= tlRingBox.top - 4 && pt.y <= tlRingBox.bottom + 4;
        underPointer = {
          desc: api.describe(f),
          lit: lit.some((el) => el.contains(f) || f.contains(el)) || tlRingLit,
          inModal: !!owner && modal && owner.contains(f),
          inTabBar: !!f.closest('.tab-bar'),
          cssHover: !!f.closest('#epg-channels, #epg-dates, #view-epg .epg-filter-control, #view-epg .epg-preview-slot') || (tlSurface && !tlCellUnder),
          behindMenu: !!document.querySelector('#view-epg .epg-group-button[aria-expanded="true"]')
            || [...document.querySelectorAll('.dropdown.open .dropdown-menu, .channel-view > .group-picker, .channel-view .edit-epg-menu')]
              .filter((menu) => api.visible(menu))
              .some((menu) => !menu.contains(f)),
          caret: document.activeElement instanceof HTMLInputElement && document.activeElement !== f
            && !!owner && owner.contains(document.activeElement),
        };
      }
    }
    const active = document.activeElement;
    const ownerRingless = !!owner && ownerMark !== 'deferred' && !lit.some((el) => owner.contains(el))
      && Array.from(owner.querySelectorAll('[data-focusable]')).some(shownStyle);
    // OK acts on the focus, lit or parked; it must not land on anything avoided.
    const safe = (el: Element) => !avoidList.some((s) => el.closest(s))
      && (!el.closest('#view-settings') || settingsSafe.some((s) => el.matches(s)));
    return {
      audit: report.kind,
      shown: report.shown,
      owner: owner ? api.describe(owner) : '',
      ownerMark,
      scope: owner ? owner.getAttribute('data-focus-scope') : null,
      unresolved: !!owner && owner.hasAttribute('data-focus-unresolved'),
      ownerRingless,
      modal,
      keyboard,
      rings,
      activeTab: document.querySelector('.tab-bar-item.active')?.getAttribute('data-section') ?? '',
      modalText: modal && owner ? (owner.textContent ?? '').replace(/\s+/g, ' ').trim() : '',
      toasts: (window as unknown as { __toasts: number }).__toasts,
      inputFocused: active instanceof HTMLInputElement,
      focusSafe: Array.from(document.querySelectorAll('.focused, .focused-parked')).every(safe),
      underPointer,
    };
  }, [input, pointer, avoid, SETTINGS_SAFE] as const);
}

function violations(step: Step, p: Probe, pointerSinceKey: boolean): string[] {
  const out: string[] = [];
  // Only a migrated (logical) scope can mark itself unresolved.
  if (p.unresolved) out.push(`focus.unresolved: ${p.scope ?? p.owner}`);
  // A prompt the pointer left hides its ring until the next key, as the
  // shared ring audit, which checks after keys, wheel steps and clicks, allows.
  const promptLeft = p.audit === 'prompt' && step.kind === 'move';
  if (p.audit && p.audit !== 'none' && !promptLeft) out.push(`rings.${p.audit}: ${p.rings.map((r) => r.desc).join(' + ')}`);
  for (const r of p.rings) {
    if (r.hoverLit) continue;
    // The pointer scrolls freely; only the D-pad must keep its ring in view.
    if (r.clipped && p.keyboard) out.push(`ring.clipped: ${r.desc} (${r.clipped})`);
    if (!r.inOwner) out.push(`ring.outside_owner: ${r.desc} (owner ${p.owner || 'none'})`);
  }
  if (step.kind === 'key' && p.keyboard) {
    for (const r of p.rings) if (r.hoverLit) out.push(`ring.outside_owner_after_key: ${r.desc}`);
  }
  if (step.kind === 'move' && pointerSinceKey && p.underPointer && !p.keyboard) {
    const u = p.underPointer;
    // A modal keeps hover dark outside itself; the tab bar shows pointer
    // hover with :hover rather than a ring.
    // A text box with the caret keeps the list ring dark; hover only tracks.
    // The guide's channel and date columns and its filters, like the tab
    // bar, show pointer hover with :hover, and its open group menu, like a
    // catalog's open sort or filter menu or the Live edit toolbar's EPG
    // menu, keeps the hover to itself.
    const exempt = (p.modal && !u.inModal) || u.inTabBar || u.cssHover || u.behindMenu || u.caret;
    if (!exempt && !u.lit) out.push(`hover.not_lit: ${u.desc} (rings ${p.rings.map((r) => r.desc).join(' + ') || 'none'})`);
  }
  return out;
}

// "Logical focus resolves" for scopes that do not hold a focus key yet: a
// key that leaves the owner with focusables but no ring. Reported, never
// failed, until the scope migrates and the violation above covers it.
function warnings(step: Step, p: Probe): string[] {
  if (step.kind !== 'key' || !p.keyboard || p.inputFocused || !p.ownerRingless) return [];
  return [`focus.unresolved_unmigrated: ${p.scope ?? p.owner}`];
}

function signature(p: Probe): string {
  return JSON.stringify([p.shown, p.owner, p.activeTab, p.rings.map((r) => r.desc), p.inputFocused, p.modalText, p.toasts]);
}

function describeStep(s: Step): string {
  switch (s.kind) {
    case 'key': return `key ${s.key}`;
    case 'type': return `type ${JSON.stringify(s.text)}`;
    case 'fill': return `fill ${JSON.stringify(s.text)}`;
    case 'wheel': return `wheel ${s.dy} at ${s.x},${s.y} (${s.target})`;
    case 'enter': return `enter ${s.surface}${s.variant ? ` (${s.variant})` : ''}`;
    default: return `${s.kind} ${s.x},${s.y} (${s.target})`;
  }
}

async function perform(page: Page, s: Step): Promise<void> {
  switch (s.kind) {
    case 'key':
      if (s.key in REMOTE_KEYS) await pressRemote(page, s.key);
      else await page.keyboard.press(s.key);
      break;
    case 'type': await page.keyboard.type(s.text); break;
    case 'fill': await page.locator('input:focus').fill(s.text, { timeout: 1000 }).catch(() => undefined); break;
    case 'move': await page.mouse.move(s.x, s.y, { steps: 2 }); break;
    case 'click':
      await page.mouse.move(s.x, s.y, { steps: 2 });
      await page.mouse.down();
      await page.mouse.up();
      break;
    case 'wheel':
      await page.mouse.move(s.x, s.y);
      await page.mouse.wheel(0, s.dy);
      break;
    case 'enter': await SURFACES[s.surface].enter(page, s.variant); break;
  }
}

async function chooseStep(page: Page, rand: () => number, p: Probe, playerSteps: number,
  name: SurfaceName | undefined): Promise<Step> {
  const surface = name ? SURFACES[name] : undefined;
  // Leave the full-screen player soon: everything else lives outside it.
  if (playerSteps >= MAX_PLAYER_STEPS && !surface?.player) return { kind: 'key', key: 'Escape' };
  if (name && surface) {
    const state = await surfaceState(page, surface);
    // Out in the player, or under another prompt, say: Back first, then enter.
    if (state !== 'present' && (state === 'away' || p.modal)) return { kind: 'key', key: 'Escape' };
    if (state === 'closed') {
      return { kind: 'enter', surface: name, ...(surface.variants ? { variant: pick(rand, surface.variants) } : {}) };
    }
  }
  if (p.inputFocused && surface?.text) {
    if (rand() < 0.25) return { kind: surface.text.kind, text: pick(rand, surface.text.values) };
  } else if (p.inputFocused && rand() < 0.3) {
    return rand() < 0.7 ? { kind: 'type', text: 'a' } : { kind: 'key', key: 'Backspace' };
  }
  if (surface?.keys && rand() < 0.1) return { kind: 'key', key: pick(rand, surface.keys) };
  const r = rand();
  if (r < 0.45) return { kind: 'key', key: pick(rand, Object.values(KEYS)) };
  if (r < 0.53) {
    if (!p.focusSafe) return { kind: 'key', key: pick(rand, ['ArrowUp', 'ArrowDown']) };
    return { kind: 'key', key: 'Enter' };
  }
  if (r < 0.60) {
    // A family backs out rarely, so it spends its steps on its surface.
    if (surface && rand() < 0.8) return { kind: 'key', key: pick(rand, Object.values(KEYS)) };
    return { kind: 'key', key: 'Escape' };
  }
  const found = await candidates(page, surface?.avoid ?? []);
  // Nor does it click away through the tab bar.
  const all = surface ? found.filter((c) => !c.tabBar) : found;
  if (r < 0.95 && all.length) {
    if (r < 0.76) {
      const c = pick(rand, all);
      return { kind: 'move', x: c.x, y: c.y, target: c.target };
    }
    if (r < 0.79) {
      const x = Math.floor(rand() * 1920);
      const y = Math.floor(rand() * 1080);
      return { kind: 'move', x, y, target: 'point' };
    }
    if (r < 0.88) {
      const safe = all.filter((c) => c.safe);
      // Mostly tabs and the avatar, so sections and the account menu cycle.
      const tabs = safe.filter((c) => c.tabBar);
      const c = pick(rand, tabs.length && rand() < 0.5 ? tabs : safe);
      if (c) return { kind: 'click', x: c.x, y: c.y, target: c.target };
    }
    const content = all.filter((x) => !x.tabBar);
    const c = pick(rand, content.length ? content : all);
    return { kind: 'wheel', x: c.x, y: c.y, dy: rand() < 0.5 ? -120 : 120, target: c.target };
  }
  return { kind: 'key', key: pick(rand, ['ArrowUp', 'ArrowDown']) };
}

async function runWalk(page: Page, label: string,
  opts: { seed?: number; steps: number; replay?: Step[]; surface?: SurfaceName }): Promise<void> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message} @ ${(e.stack ?? '').split('\n').slice(1, 3).join(' | ').trim()}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    // Aborted stub routes (the LAN service probe) log as resource failures.
    if (/^Failed to load resource/.test(text)) return;
    errors.push(`console.error: ${text}`);
  });
  const surface = opts.surface ? SURFACES[opts.surface] : undefined;
  const pseudo = !!surface?.pseudo && (opts.seed ?? 0) % 2 === 1;
  const avoid = surface?.avoid ?? [];
  await seed(page, surface?.needs ?? [], pseudo);
  await surface?.seed?.(page);
  // From NOW, as the guide is built, but running: the walk's key timing reads it.
  await startClock(page);
  await page.goto(pseudo ? '/?pseudo=1' : '/');
  await expect(page.locator('#view-channels')).toBeVisible();
  await expect(page.locator('#view-channels [data-list-position="0"]')).toBeVisible();

  const rand = mulberry32(opts.seed ?? 0);
  const log: Step[] = [];
  const findings: Finding[] = [];
  const warned = new Map<string, { count: number; step: number }>();
  const seen = new Set<string>();
  const keepGoing = E2E_ENV.fuzzContinue;
  let pointerSinceKey = false;
  let pointer: { x: number; y: number } | null = null;
  let playerSteps = 0;
  let enterMisses = 0;
  let p = await probe(page, 'start', null, avoid);

  const record = (violation: string, state: Probe) => {
    // One report per kind of violation on a kind of element.
    const kind = violation.replace(/\[[^\]]*\]|\([^)]*\)|\d+/g, '');
    if (keepGoing && seen.has(kind)) return;
    seen.add(kind);
    findings.push({ step: log.length, violation, state: JSON.stringify(state) });
  };

  const check = async (step: Step, still: boolean) => {
    await settle(page);
    let state = await probe(page, describeStep(step), pointer, avoid);
    let found = violations(step, state, pointerSinceKey && !still);
    if (found.length) {
      // Panels slide and smooth scrolls land; only a state that stays wrong
      // counts. The app's timers run at once; CSS and scrolls run until still.
      await runTimers(page, 600);
      state = await stillState(() => probe(page, describeStep(step), pointer, avoid));
      found = violations(step, state, pointerSinceKey && !still);
    }
    for (const v of found) record(v, state);
    for (const w of warnings(step, state)) {
      const entry = warned.get(w) ?? { count: 0, step: log.length };
      entry.count++;
      warned.set(w, entry);
    }
    while (errors.length) record(errors.shift()!, state);
    return state;
  };

  const doStep = async (step: Step) => {
    log.push(step);
    // A move to where the pointer already rests fires no events at all.
    const still = step.kind === 'move' && pointer?.x === step.x && pointer.y === step.y;
    await perform(page, step);
    // An enter clicks and presses its way in: the walk no longer says where
    // the pointer rests, and the keys may own the surface.
    if (step.kind === 'enter') pointer = null;
    if (step.kind === 'key' || step.kind === 'type' || step.kind === 'fill' || step.kind === 'enter') pointerSinceKey = false;
    else if (!still) {
      pointerSinceKey = true;
      pointer = { x: step.x, y: step.y };
    }
    p = await check(step, still);
    playerSteps = p.shown.length === 1 && p.shown[0] === 'view-player' ? playerSteps + 1 : 0;
    if (step.kind === 'enter') {
      const present = await surfaceState(page, SURFACES[step.surface]) === 'present';
      enterMisses = present ? 0 : enterMisses + 1;
      if (enterMisses === MAX_ENTER_MISSES) record(`surface.unreachable: ${step.surface}`, p);
      const scope = scopeOf(SURFACES[step.surface], step.variant);
      if (present && p.scope !== scope) {
        // An enter may still be landing: only a scope that stays wrong counts.
        await runTimers(page, 600);
        p = await stillState(() => probe(page, describeStep(step), pointer, avoid));
        if (p.scope !== scope) record(`surface.scope: ${step.surface} is owned by ${p.scope ?? p.owner}, not ${scope}`, p);
      }
    }
  };

  // From anywhere, a few Backs and Ups must change something on screen.
  const liveness = async () => {
    let before = signature(p);
    for (const key of ['Escape', 'ArrowUp', 'Escape', 'ArrowUp', 'Escape', 'ArrowUp']) {
      await doStep({ kind: 'key', key });
      const after = signature(p);
      if (after !== before) return;
      before = after;
    }
    record('trap: Back and Up changed nothing', p);
  };

  const steps = opts.replay ?? [];
  const total = opts.replay ? steps.length : opts.steps;
  for (let i = 0; i < total; i++) {
    if (!keepGoing && findings.length) break;
    if (opts.replay) {
      await doStep(steps[i]);
      continue;
    }
    if (i > 0 && i % LIVENESS_EVERY === 0) await liveness();
    await doStep(await chooseStep(page, rand, p, playerSteps, opts.surface));
  }

  const exits = await page.evaluate(() => (window as unknown as { __exitRequests: number }).__exitRequests);
  test.info().annotations.push({ type: 'focus-fuzz', description: `${label}: ${log.length} steps, ${exits} exit requests` });
  for (const [w, { count, step }] of warned) {
    test.info().annotations.push({ type: 'focus-fuzz-warning', description: `${label}: ${w} x${count}, first at step ${step}` });
  }
  if (findings.length) {
    const lines = log.map((s, i) => `${String(i + 1).padStart(4)} ${describeStep(s)}`);
    const first = findings[0];
    const env = [opts.surface ? `FOCUS_FUZZ_SURFACE=${opts.surface}` : '',
      opts.seed !== undefined ? `FOCUS_FUZZ_SEED=${opts.seed}` : ''].filter(Boolean).join(' ');
    const message = [
      `${label}: ${findings.length} focus invariant violation(s)`,
      ...findings.map((f) => `  step ${f.step}: ${f.violation}\n${log.slice(Math.max(0, f.step - 8), f.step)
        .map((s, i) => `      ${Math.max(0, f.step - 8) + i + 1} ${describeStep(s)}`).join('\n')}`),
      `state at step ${first.step}: ${first.state}`,
      'steps:',
      ...lines,
      `replay: ${env ? `${env} ` : ''}FOCUS_FUZZ_REPLAY='${JSON.stringify(log.slice(0, findings[findings.length - 1].step))}'`,
    ].join('\n');
    expect(findings, message).toEqual([]);
  }
}

const replay = E2E_ENV.fuzzReplay;
const stepCount = E2E_ENV.fuzzSteps || DEFAULT_STEPS;
const chosenSeeds = E2E_ENV.fuzzSeeds;
const families = E2E_ENV.fuzzSurfaces ?? ['walk', ...Object.keys(SURFACES)];

// Runs in CI, where the walks don't.
test('every focus scope is fuzzed or says why not', () => {
  const fuzzed = new Set(Object.values(SURFACES).flatMap(({ scope }) => typeof scope === 'string' ? [scope] : Object.values(scope)));
  expect(SURFACE_IDS.filter((id) => fuzzed.has(id) === id in FUZZ_GAPS), 'list each in a SURFACES scope or FUZZ_GAPS, not both')
    .toEqual([]);
  const unmatched = Object.entries(SURFACES).filter(([, { scope, variants }]) => typeof scope !== 'string'
    && Object.keys(scope).sort().join() !== [...variants ?? []].sort().join());
  expect(unmatched.map(([name]) => name), 'a scope by variant names each variant').toEqual([]);
});

if (E2E_ENV.fuzz) test.describe('focus fuzz', () => {
  if (replay) {
    test('replay', async ({ page }) => {
      test.setTimeout(0);
      const surface = families[0] in SURFACES ? families[0] as SurfaceName : undefined;
      await runWalk(page, 'replay', { seed: chosenSeeds?.[0], steps: 0, replay: JSON.parse(replay) as Step[], surface });
    });
    return;
  }
  for (const family of families) {
    if (family !== 'walk' && !(family in SURFACES)) throw new Error(`unknown FOCUS_FUZZ_SURFACE family: ${family}`);
    const surface = family === 'walk' ? undefined : family as SurfaceName;
    const defaults = !surface ? DEFAULT_SEEDS : surface === 'detail' ? DEFAULT_DETAIL_SEEDS : SURFACE_SEEDS;
    for (const s of chosenSeeds ?? defaults) {
      const title = surface ? `${surface} seed ${s}` : `seed ${s}`;
      test(title, async ({ page }) => {
        test.fixme(!chosenSeeds && title in KNOWN_FAILING, KNOWN_FAILING[title]);
        test.setTimeout(Math.max(60_000, stepCount * 1500));
        await runWalk(page, title, { seed: s, steps: stepCount, surface });
      });
    }
  }
});
