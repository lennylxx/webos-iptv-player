import { test, expect, routeLiveManifest, type Page } from './helpers';
import { E2E_ENV } from '../playwright.config';
import { seedXtream } from './fixtures/xtream';
import type { SurfaceId } from '../src/navigation/scope-ids';
import { channelPlaylist, guide } from './fixtures/live';
import {
  KEYS, DIRECTIONS, SURFACE_IDS, seededRandom, type Gap, installNavBox, type Direction, type NavBoxWindow,
} from './navigation-helpers';
import {
  type Box, type Item, type Focus, type ProbeScreen, type Probe, type ProbeWindow, type Screen,
  probeOf, readFocus, opened,
} from './sweep/shared';
import { tabbarScreens } from './sweep/tabbar';
import { liveScreens } from './sweep/live';
import { guideScreens } from './sweep/guide';
import { catalogScreens } from './sweep/catalog';
import { searchScreens } from './sweep/search';
import { playerScreens } from './sweep/player';
import { settingsScreens } from './sweep/settings';
import { parentalScreens } from './sweep/parental';
import { reminderScreens } from './sweep/reminders';

// Generic D-pad invariants on every main screen, with no rules of the
// screen's own (navigation-catalog-detail.spec.ts has those for the detail screens):
//   A. Focus after a key is on screen: laid out, inside the viewport once
//      settled, and not covered, unless it left Up to the tab bar.
//   B. Left and Right land on the source's line, the pressed way, or cross
//      between side-by-side columns listed in a screen's `cross`; they stay
//      only when the source's own nav container holds nothing navigable on
//      its line that way.
//   C. Up and Down change line, the pressed way, never stepping beside the
//      source on its own line, or stay.
//   D. From the screen's first focus, arrow keys reach everything on screen.
//   E. No page or console errors.
// Each screen runs every key from a sample of what is on screen, placed by
// hover with another element hovered first so nothing remembered carries
// over (by keys along the found paths where hover cannot place focus), a
// bounded search over keys from the first focus, and (in the chromium
// project only) a seeded keyboard-only walk.

// --- Confirmed app bugs: each fails the run once fixed, so its entry goes
// with the fix. The sweep must still see each one; walks only tolerate them.
interface Known {
  // The screens it shows on, by name.
  screen: RegExp; invariant: string; direction: Direction | '-';
  // The elements the key starts on (for D, the elements no key reaches).
  from: RegExp;
  observed: string; why: string;
}

const KNOWN_FAILING: Known[] = [];

// Surfaces no screen opens: a `todo` a screen should cover, or covered
// `elsewhere`.
const SWEEP_GAPS: Partial<Record<SurfaceId, Gap>> = {
  'tabbar:tabs': { elsewhere: 'every screen reaches it with Up, and e2e/tab-bar.spec.ts walks it' },
  'player.menu:phone': { elsewhere: 'needs a faked bundled service; e2e/phone-remote.spec.ts walks its one row and Back' },
  'view.player': { elsewhere: 'the player has no focus ring; arrows switch channels or open the sidebar and menu, walked in e2e/player.spec.ts' },
};

// Installed before the app loads, so every probe is one page round trip.
function installProbe(): void {
  const navBox = (el: Element): DOMRect => (window as unknown as NavBoxWindow).__navBox(el);
  const boxOf = (el: Element): Box => {
    const r = navBox(el);
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
  };
  const nameOf = (el: Element): string => el.getAttribute('data-key') || el.id || '';
  const pathOf = (el: Element, root: Element): string => {
    const parts: number[] = [];
    let node: Element = el;
    while (node !== root && node.parentElement) {
      parts.unshift(Array.prototype.indexOf.call(node.parentElement.children, node) as number);
      node = node.parentElement;
    }
    return `@${parts.join('.')}`;
  };
  const elements = (s: ProbeScreen) => {
    const root = document.querySelector(s.root);
    const els = root ? Array.from(root.querySelectorAll(s.focusables)) : [];
    // An element's key or id, else its classes and place among their kind.
    const shape = (el: Element) => `${el.tagName.toLowerCase()}.${Array.from(el.classList)
      .filter((c) => c !== 'focused' && c !== 'active' && c !== 'focused-parked').join('.')}`;
    const counts: Record<string, number> = {};
    const seen: Record<string, number> = {};
    const ids = new Map<Element, string>();
    for (const el of els) counts[nameOf(el)] = (counts[nameOf(el)] || 0) + 1;
    for (const el of els) {
      const name = nameOf(el);
      if (name && counts[name] === 1) { ids.set(el, name); continue; }
      const kind = shape(el);
      seen[kind] = (seen[kind] || 0) + 1;
      ids.set(el, `${kind}#${seen[kind] - 1}`);
    }
    // Pooled cells change node as they scroll, so their text names them.
    if (s.cells) {
      const rows = s.cellRow && root ? Array.from(root.querySelectorAll(s.cellRow)) : [];
      for (const el of els) {
        if (!el.matches(s.cells)) continue;
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        const r = navBox(el);
        const mid = (r.top + r.bottom) / 2;
        const row = rows.find((x) => { const q = navBox(x); return q.top <= mid && q.bottom > mid; });
        const rowText = row ? (row.textContent || '').replace(/\s+/g, ' ').trim() : '';
        ids.set(el, `cell:${rowText}|${text}`);
      }
    }
    const idOf = (el: Element) => ids.get(el) || pathOf(el, root!);
    return { root, els, idOf };
  };
  const describe = (el: Element): string => {
    const name = nameOf(el);
    const text = (el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 24);
    return `${el.tagName.toLowerCase()}.${Array.from(el.classList).slice(0, 2).join('.')}${
      name ? `[${name}]` : ''}${text ? ` "${text}"` : ''}`;
  };
  const hiddenWhy = (el: Element, s?: ProbeScreen): string => {
    const r = navBox(el);
    if (r.width <= 0 || r.height <= 0) return 'not laid out';
    if (getComputedStyle(el).visibility === 'hidden') return 'visibility hidden';
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) {
      return `off screen at ${Math.round(r.left)},${Math.round(r.top)}`;
    }
    const hit = document.elementFromPoint(x, y);
    if (!hit) return 'nothing at its center';
    if (el.contains(hit)) return '';
    if (hit.contains(el) && getComputedStyle(el).pointerEvents === 'none') return '';
    // The ring drawn over the focused cell does not cover it.
    if (s && s.ring && hit.closest(s.ring)) return '';
    return `covered by ${describe(hit)}`;
  };
  const toItem = (s: ProbeScreen, el: Element, id: string): Item => {
    const parent = el.parentElement;
    const container = el.closest('[data-nav-container]');
    const r = navBox(el);
    let tag = '';
    for (const [selector, attribute] of s.tags) {
      const owner = el.closest(selector);
      if (owner) { tag = owner.getAttribute(attribute) || ''; break; }
    }
    return {
      id,
      label: describe(el),
      box: boxOf(el),
      column: (s.columns.find(([, sel]) => el.closest(sel)) || ['main'])[0],
      group: parent ? pathOf(parent, document.body) : '',
      hidden: hiddenWhy(el, s),
      container: container ? pathOf(container, document.body) : '',
      navigable: r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden',
      tag,
    };
  };
  // The frames a key renders, then the zero-delay work it queued.
  const settle = () => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)));
  });
  const focus = (s: ProbeScreen): Focus => {
    const owner = document.querySelector('[data-ring-owner]');
    const ownerName = owner ? owner.getAttribute('data-focus-scope') || owner.id || owner.className : 'none';
    const { root, els, idOf } = elements(s);
    const inside = s.inTabBar
      ? !!root && ownerName === s.scope
      : !!root && !!owner && (owner === root || root.contains(owner) || owner.contains(root));
    if (!inside && owner && (owner.closest('#tab-bar, .tab-bar') || owner.querySelector('.tab-bar-inner'))) {
      return { kind: 'tab', item: null, owner: ownerName };
    }
    if (!root || !inside) {
      return { kind: 'other', item: null, owner: ownerName };
    }
    let el: Element | null = null;
    const active = document.activeElement;
    if (active && active.tagName === 'INPUT' && root.contains(active)) {
      const target = active.closest(s.focusables);
      if (target && els.indexOf(target) >= 0) el = target;
    }
    // A painted surface rings its focused cell: the cell under the ring.
    const ring = s.ring ? root.querySelector(s.ring) : null;
    if (!el && ring && ring.classList.contains('focused') && s.cells) {
      const rb = navBox(ring);
      let best = 0;
      for (const cell of els) {
        if (!cell.matches(s.cells)) continue;
        const cb = navBox(cell);
        const w = Math.min(rb.right, cb.right) - Math.max(rb.left, cb.left);
        const h = Math.min(rb.bottom, cb.bottom) - Math.max(rb.top, cb.top);
        if (w > 0 && h > 0 && w * h > best) { best = w * h; el = cell; }
      }
    }
    if (!el) {
      for (const lit of Array.from(root.querySelectorAll('.focused'))) {
        const target = lit.closest(s.focusables);
        if (target && els.indexOf(target) >= 0) { el = target; break; }
      }
    }
    if (!el) return { kind: 'none', item: null, owner: ownerName };
    return { kind: 'item', item: toItem(s, el, idOf(el)), owner: ownerName };
  };
  const find = (s: ProbeScreen, id: string): Element | null => {
    const { els, idOf } = elements(s);
    return els.find((el) => idOf(el) === id) || null;
  };
  let homes: Array<[Element, number, number]> = [];
  const goHome = () => {
    for (const [el, top, left] of homes) {
      if (el.scrollTop !== top) el.scrollTop = top;
      if (el.scrollLeft !== left) el.scrollLeft = left;
    }
  };
  let hovered: Element | null = null;
  const hover = (el: Element, s: ProbeScreen) => {
    if (hovered && hovered !== el) hovered.dispatchEvent(new CustomEvent('nav:unhover', { bubbles: true }));
    hovered = el;
    const surface = s.cells && s.surface && el.matches(s.cells) ? document.querySelector(s.surface) : null;
    if (surface) {
      // The surface hit-tests the pointer instead of hovering a cell.
      const r = navBox(el);
      surface.dispatchEvent(new CustomEvent('nav:pointermove', {
        bubbles: true, detail: { clientX: (r.left + r.right) / 2, clientY: (r.top + r.bottom) / 2 },
      }));
      return;
    }
    el.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  };
  const probe: Probe = {
    scan(s) {
      const { els, idOf } = elements(s);
      return els.map((el) => toItem(s, el, idOf(el)));
    },
    focus,
    async after(s, from) {
      await settle();
      let now = focus(s);
      // A list may still be scrolling its focus into view.
      if (now.item && now.item.hidden) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        now = focus(s);
      }
      const source = find(s, from);
      return { focus: now, from: source ? boxOf(source) : null };
    },
    home(s) {
      const root = document.querySelector(s.root);
      const all = root ? [root, ...Array.from(root.querySelectorAll('*'))] : [];
      homes = all.filter((el) => el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth)
        .map((el): [Element, number, number] => [el, el.scrollTop, el.scrollLeft]);
    },
    async place(s, id, other) {
      const active = document.activeElement as HTMLElement | null;
      let target = find(s, id);
      // A field with the caret only notes what the pointer hovers; keep it
      // focused when it is itself the target.
      if (active && active.tagName === 'INPUT' && active !== target && document.querySelector(s.root)?.contains(active)) {
        active.blur();
      }
      const away = other !== null ? find(s, other) : null;
      if (away) {
        hover(away, s);
        await settle();
      }
      target = find(s, id);
      // A virtual list scrolled away has dropped it: scroll back, as a wheel
      // would, to where the screen started.
      for (let i = 0; i < 4 && !target && homes.length; i++) {
        goHome();
        await settle();
        target = find(s, id);
      }
      if (!target) return 'gone';
      if (hiddenWhy(target, s)) {
        // Brought on screen first, as a wheel would.
        target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        await settle();
        target = find(s, id);
        if (!target) return 'gone after scrolling into view';
      }
      hover(target, s);
      for (let i = 0; i < 4; i++) {
        await settle();
        const now = focus(s);
        if (now.item && now.item.id === id) return now.item.hidden ? `focused but ${now.item.hidden}` : '';
      }
      const now = focus(s);
      return `hover left focus on ${now.item ? now.item.id : now.kind}`;
    },
  };
  (window as unknown as ProbeWindow).__navProbe = probe;
}

// The focus fuzz's 200 channels and 12-channel guide, with "one" in some
// channel and programme names so a search finds every kind.
async function seed(page: Page): Promise<void> {
  await seedXtream(page, { catalog: 'large' });
  const playlist = channelPlaylist(200, { name: (i) => `${i % 20 === 1 ? 'One' : 'Ch'} ${i}` });
  // Registered after the fixture's routes, so these win.
  await page.route('**/get.php*', (r) => r.fulfill({
    status: 200, contentType: 'application/x-mpegurl', body: playlist,
  }));
  const xmltv = guide(12, { title: (c, i) => `${i % 4 ? 'Show' : 'One'} ${c}-${i}` });
  await page.route('**/xmltv.php*', (r) => r.fulfill({ status: 200, contentType: 'application/xml', body: xmltv }));
  await routeLiveManifest(page);
  await page.addInitScript(() => {
    localStorage.setItem('iptv_animation_mode', JSON.stringify('essential'));
  });
  await installNavBox(page);
  await page.addInitScript(installProbe);
}

// --- Screens
// Ordered so Playwright's count-based 4-way --shard splits the heaviest
// families (player, settings) evenly across shards.

const SCREENS: Screen[] = [
  ...settingsScreens,
  ...parentalScreens,
  ...liveScreens,
  ...reminderScreens,
  ...playerScreens,
  ...tabbarScreens,
  ...searchScreens,
  ...catalogScreens,
  ...guideScreens,
];

// --- Checking one key

interface Violation { invariant: string; from: string; direction: Direction | '-'; detail: string }

const vkey = (v: { invariant: string; from: string; direction: string }) => `${v.invariant} ${v.from} ${v.direction}`;
const knows = (k: Known, v: Violation) =>
  k.invariant === v.invariant && k.direction === v.direction && k.from.test(v.from);
const isKnown = (s: Screen, v: Violation) => KNOWN_FAILING.some((k) => k.screen.test(s.name) && knows(k, v));

const fmt = (b: Box) => `${Math.round(b.left)},${Math.round(b.top)}-${Math.round(b.right)},${Math.round(b.bottom)}`;

interface Verdict { violations: Violation[]; allowed: string[] }

function judge(s: Screen, from: Item, direction: Direction, pre: Item[], focus: Focus, fromAfter: Box | null): Verdict {
  const violations: Violation[] = [];
  const allowed: string[] = [];
  const fail = (invariant: string, detail: string) => violations.push({ invariant, from: from.id, direction, detail });
  const lineInvariant = direction === 'left' || direction === 'right' ? 'B' : 'C';
  if (focus.kind === 'tab') {
    if (direction !== 'up') fail(lineInvariant, 'left to the tab bar');
    return { violations, allowed };
  }
  if (focus.kind !== 'item') {
    fail('A', focus.kind === 'none' ? 'no element has focus' : `the keys went to ${focus.owner}`);
    return { violations, allowed };
  }
  const to = focus.item!;
  if (to.hidden) fail('A', `${to.label} is ${to.hidden}`);
  const cx = (b: Box) => (b.left + b.right) / 2;
  const cy = (b: Box) => (b.top + b.bottom) / 2;
  if (to.id === from.id) {
    if (lineInvariant !== 'B') return { violations, allowed };
    // Anything on the line that way is where Left or Right should have gone.
    const ahead = aheadOnLine(from, direction, pre);
    if (ahead) fail('B', `stayed, with ${ahead.label} on its line that way (${fmt(ahead.from)} to ${fmt(ahead.box)})`);
    return { violations, allowed };
  }
  // Both boxes as the key found them, so a pane scrolling its new focus into
  // view under a fixed source cannot turn the move around; after the key
  // only for an element a virtual list adds.
  const before = pre.find((i) => i.id === to.id);
  const [S, T] = before ? [from.box, before.box] : [fromAfter ?? from.box, to.box];
  const overlap = Math.min(S.bottom, T.bottom) - Math.max(S.top, T.top);
  let wrong = '';
  if (lineInvariant === 'B') {
    const way = direction === 'right' ? cx(T) > cx(S) : cx(T) < cx(S);
    if (overlap <= 0.5) wrong = `off its line (${fmt(S)} to ${fmt(T)})`;
    else if (!way) wrong = `the wrong way (${fmt(S)} to ${fmt(T)})`;
  } else {
    const way = direction === 'down' ? cy(T) > cy(S) : cy(T) < cy(S);
    const sameLine = overlap >= 0.5 * Math.min(S.bottom - S.top, T.bottom - T.top);
    const beside = T.left >= S.right - 1 || T.right <= S.left + 1;
    if (sameLine && beside) wrong = `beside it on its line (${fmt(S)} to ${fmt(T)})`;
    else if (!way) wrong = `the wrong way (${fmt(S)} to ${fmt(T)})`;
  }
  if (!wrong) return { violations, allowed };
  const rule = s.cross.find((c) => c.from === from.column && c.to === to.column && c.direction === direction);
  if (!rule) fail(lineInvariant, `-> ${to.label} [${to.column}], ${wrong}`);
  else if (rule.sameTag && from.tag && to.tag !== from.tag) {
    fail(lineInvariant, `-> ${to.label} [${to.column}], which is ${to.tag || 'untagged'}, not ${from.tag}`);
  } else if (rule.fromEdge && aheadOnLine(from, direction, pre)) {
    const ahead = aheadOnLine(from, direction, pre)!;
    fail(lineInvariant, `-> ${to.label} [${to.column}], past ${ahead.label} on its line that way`);
  } else allowed.push(`${from.label} ${direction} -> ${to.label} (${rule.from} -> ${rule.to})`);
  return { violations, allowed };
}

// As the key found it: anything navigable on the source's line that way,
// within the source's own nav container. A screen that moves its own focus
// (the guide) has none.
function aheadOnLine(from: Item, direction: Direction, pre: Item[]): { label: string; box: Box; from: Box } | null {
  if (direction !== 'left' && direction !== 'right') return null;
  const source = pre.find((i) => i.id === from.id) ?? from;
  const S = source.box;
  const cx = (b: Box) => (b.left + b.right) / 2;
  const ahead = source.container ? pre.find((i) => i.id !== source.id && i.navigable && i.container === source.container
    && Math.min(S.bottom, i.box.bottom) - Math.max(S.top, i.box.top) > 0.5
    && (direction === 'right' ? cx(i.box) - cx(S) > 5 : cx(S) - cx(i.box) > 5)) : undefined;
  return ahead ? { label: ahead.label, box: ahead.box, from: S } : null;
}

interface Run {
  violations: Violation[];
  allowed: Set<string>;
  pairs: number;
  skipped: string[];
  // (from, direction) -> where the key went, for travel by keys.
  edges: Map<string, Map<Direction, string>>;
}

const newRun = (): Run => ({ violations: [], allowed: new Set(), pairs: 0, skipped: [], edges: new Map() });

const TAB = '<tab bar>';

// Press one key from the focused `from`, and judge where it went.
async function step(page: Page, s: Screen, from: Item, direction: Direction, run: Run): Promise<Focus> {
  const p = probeOf(s);
  const pre = await page.evaluate((q) => (window as unknown as ProbeWindow).__navProbe.scan(q), p);
  await page.keyboard.press(KEYS[direction]);
  const { focus, from: fromAfter } = await page.evaluate(([q, id]) =>
    (window as unknown as ProbeWindow).__navProbe.after(q, id), [p, from.id] as const);
  run.pairs++;
  if (focus.kind !== 'item' && (focus.kind !== 'tab' || s.inTabBar)
    && s.closedBy?.keys.includes(direction) && await s.closedBy.closed(page)) {
    run.allowed.add(`${from.label} ${direction} closes the screen`);
    if (!run.edges.has(from.id)) run.edges.set(from.id, new Map());
    run.edges.get(from.id)!.set(direction, '<closed>');
    await s.open(page);
    return { kind: 'other', item: null, owner: 'closed' };
  }
  const verdict = judge(s, from, direction, pre, focus, fromAfter);
  run.violations.push(...verdict.violations);
  for (const a of verdict.allowed) run.allowed.add(a);
  const to = focus.kind === 'item' ? focus.item!.id : focus.kind === 'tab' ? TAB : `<${focus.kind}>`;
  if (!run.edges.has(from.id)) run.edges.set(from.id, new Map());
  run.edges.get(from.id)!.set(direction, to);
  return focus;
}

// Back from the tab bar into the screen.
async function leaveTabBar(page: Page, s: Screen): Promise<Focus> {
  let focus = await readFocus(page, s);
  if (focus.kind === 'tab') {
    await page.keyboard.press('ArrowDown');
    await expect.poll(async () => (focus = await readFocus(page, s)).kind).not.toBe('tab');
  }
  return focus;
}

// Keys along the shortest known path from where focus is to `id`. With no
// known path, a key not yet tried from where focus is finds more (an open
// menu takes no hover outside it, but a key closes it).
async function travel(page: Page, s: Screen, id: string, run: Run): Promise<boolean> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const focus = await leaveTabBar(page, s);
    if (focus.kind !== 'item') return false;
    const at = focus.item!;
    if (at.id === id) return true;
    const back = new Map<string, { prev: string; direction: Direction }>();
    const queue = [at.id];
    const seen = new Set(queue);
    while (queue.length && !seen.has(id)) {
      const from = queue.shift()!;
      for (const [direction, to] of run.edges.get(from) ?? []) {
        if (seen.has(to) || to.startsWith('<')) continue;
        seen.add(to);
        back.set(to, { prev: from, direction });
        queue.push(to);
      }
    }
    if (!seen.has(id)) {
      const known = run.edges.get(at.id);
      const untried = DIRECTIONS.find((d) => !known?.has(d));
      if (!untried) return false;
      await step(page, s, at, untried, run);
      continue;
    }
    const path: string[] = [];
    for (let to = id; back.has(to); to = back.get(to)!.prev) path.unshift(to);
    // Where a key goes can depend on the way there: note what each one did,
    // and plan again from wherever a key strays.
    let from = at.id;
    for (const to of path) {
      const direction = back.get(to)!.direction;
      await page.keyboard.press(KEYS[direction]);
      const now = await readFocus(page, s);
      const got = now.kind === 'item' ? now.item!.id : now.kind === 'tab' ? TAB : `<${now.kind}>`;
      run.edges.get(from)!.set(direction, got);
      if (got !== to) break;
      from = to;
    }
  }
  const focus = await readFocus(page, s);
  return focus.item?.id === id;
}

// Focus `id` by hover with `other` hovered first, else by keys.
async function place(page: Page, s: Screen, id: string, other: string | null, run: Run): Promise<string> {
  await leaveTabBar(page, s);
  const why = await page.evaluate(([q, target, away]) =>
    (window as unknown as ProbeWindow).__navProbe.place(q, target, away), [probeOf(s), id, other] as const);
  if (!why) return '';
  if (await travel(page, s, id, run)) {
    const focus = await readFocus(page, s);
    return focus.item?.hidden ? `reached by keys but ${focus.item.hidden}` : '';
  }
  return `${why}, and keys found no way there`;
}

// Every visible element, capped at `cap` but always the first and last of
// each run of siblings.
function sample(items: Item[], cap: number): Item[] {
  const groups = new Map<string, Item[]>();
  for (const item of items) groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
  const must = new Set<Item>();
  for (const group of groups.values()) { must.add(group[0]); must.add(group[group.length - 1]); }
  const rest = items.filter((i) => !must.has(i));
  const room = Math.max(cap - must.size, 0);
  const picked = new Set<Item>(must);
  for (let i = 0; i < Math.min(room, rest.length); i++) picked.add(rest[Math.floor((i * rest.length) / Math.min(room, rest.length))]);
  return items.filter((i) => picked.has(i));
}

async function onScreen(page: Page, s: Screen): Promise<Item[]> {
  const all = await page.evaluate((q) => (window as unknown as ProbeWindow).__navProbe.scan(q), probeOf(s));
  return all.filter((i) => !i.hidden);
}

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`page error: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    // The LAN service probe helpers.ts aborts on purpose.
    if (m.location().url.startsWith('http://127.0.0.1:8890')) return;
    errors.push(`console error: ${m.text()}`);
  });
  return errors;
}

// NAV_REPORT=1 prints what each test covered.
function report(s: Screen, kind: string, lines: string[]): void {
  test.info().annotations.push({ type: `${s.name} ${kind}`, description: lines.join('\n') });
  if (E2E_ENV.navReport) console.log(`[${test.info().project.name}] ${s.name} ${kind}\n  ${lines.join('\n  ')}`);
}

function expectClean(s: Screen, run: Run, errors: string[], requireKnown: boolean): void {
  const unexpected = run.violations.filter((v) => !isKnown(s, v));
  const unique = new Map(unexpected.map((v) => [`${vkey(v)}: ${v.detail}`, v]));
  expect([...unique.keys()], `${s.name}: navigation invariants`).toEqual([]);
  if (requireKnown) {
    const fixed = KNOWN_FAILING.filter((k) => k.screen.test(s.name) && !run.violations.some((v) => knows(k, v)));
    expect(fixed.map((k) => `${k.invariant} ${String(k.from)} ${k.direction} no longer fails: remove it from KNOWN_FAILING`)).toEqual([]);
  }
  expect(errors, `${s.name}: page and console errors`).toEqual([]);
}

const CAP = 40;
const SEARCH_PRESSES = 400;
const WALK_PRESSES = 150;

test('every focus scope is swept or says why not', () => {
  const swept = new Set(SCREENS.map((s) => s.scope));
  expect(SURFACE_IDS.filter((id) => swept.has(id) === id in SWEEP_GAPS), 'list each in a SCREENS scope or SWEEP_GAPS, not both')
    .toEqual([]);
});

for (const s of SCREENS) {
  test.describe(s.name, () => {
    test(`every arrow key from what ${s.name} shows, and arrow keys reach all of it`, { tag: '@sweep' }, async ({ page }) => {
      test.setTimeout(240_000);
      const errors = watchErrors(page);
      await seed(page);
      await s.seed?.(page);
      await opened(page, s);
      await page.evaluate((q) => (window as unknown as ProbeWindow).__navProbe.home(q), probeOf(s));
      const visible = await onScreen(page, s);
      const start = (await readFocus(page, s)).item!;
      expect(visible.length).toBeGreaterThan(0);
      const run = newRun();

      // D: explore by keys from the first focus, pressing every key from
      // wherever focus is, and placing focus (by hover, else by keys along
      // found paths) on a reached element with keys left to try.
      const want = new Set(visible.map((i) => i.id));
      const reached = [start.id];
      const tried = new Map<string, Direction[]>();
      const untried = (id: string) => DIRECTIONS.filter((d) => !(tried.get(id) ?? []).includes(d));
      const missing = () => visible.some((i) => !reached.includes(i.id));
      const open = (id: string) => untried(id).length > 0 && (want.has(id) || (!!s.followScroll && missing()
        && !reached.some((r) => want.has(r) && untried(r).length)));
      // Off screen, every key from the open element nearest a missing one
      // as laid out now, so the search heads back rather than walking the
      // whole of what scrolls.
      const nearestOpen = async (here?: string): Promise<string | undefined> => {
        const candidates = reached.filter(open);
        if (here) candidates.unshift(...candidates.splice(candidates.indexOf(here), 1));
        if (candidates.length < 2) return candidates[0];
        const now = new Map((await page.evaluate((q) => (window as unknown as ProbeWindow).__navProbe.scan(q), probeOf(s)))
          .map((i) => [i.id, i.box]));
        const targets = visible.filter((i) => !reached.includes(i.id)).map((i) => now.get(i.id) ?? i.box);
        const gap = (a: Box) => Math.min(...targets.map((b) => Math.hypot(
          Math.max(0, a.left - b.right, b.left - a.right), Math.max(0, a.top - b.bottom, b.top - a.bottom))));
        let best = candidates[0];
        let bestGap = Infinity;
        for (const id of candidates) {
          const box = now.get(id);
          const g = box ? gap(box) : Infinity;
          if (g < bestGap) { best = id; bestGap = g; }
        }
        return best;
      };
      let presses = 0;
      while (presses < SEARCH_PRESSES) {
        const at = (await leaveTabBar(page, s)).item;
        const here = at && reached.includes(at.id) && open(at.id) ? at.id : undefined;
        const next = here && want.has(here) ? here
          : reached.find((id) => want.has(id) && open(id)) ?? await nearestOpen(here);
        if (!next) break;
        if (at && next === here) {
          const direction = untried(at.id)[0];
          tried.set(at.id, [...(tried.get(at.id) ?? []), direction]);
          const focus = await step(page, s, at, direction, run);
          presses++;
          const to = focus.item?.id;
          if (to && (want.has(to) || s.followScroll) && !reached.includes(to)) reached.push(to);
          continue;
        }
        const away = visible.find((i) => i.id !== next)?.id ?? null;
        const why = await place(page, s, next, away, run);
        if (why) {
          run.skipped.push(`search: ${next}: ${why}`);
          tried.set(next, DIRECTIONS);
        }
      }
      const unreachable = visible.filter((i) => !reached.includes(i.id));
      if (presses >= SEARCH_PRESSES && unreachable.length) {
        throw new Error(`${s.name}: search budget exhausted after ${presses} presses; `
          + `still missing: ${unreachable.map((i) => i.label).join(', ')}`);
      }
      for (const i of unreachable) {
        run.violations.push({ invariant: 'D', from: i.id, direction: '-', detail: `${i.label} is not reached by keys` });
      }
      const searchPairs = run.pairs;

      // Every key from a sample, each placed afresh.
      const picked = sample(visible, CAP);
      let ran = 0;
      for (const item of picked) {
        for (const direction of DIRECTIONS) {
          // Through an element of another column or line first.
          const away = picked.find((i) => i.id !== item.id && i.group !== item.group)?.id
            ?? picked.find((i) => i.id !== item.id)?.id ?? null;
          const why = await place(page, s, item.id, away, run);
          if (why) { run.skipped.push(`sweep: ${item.id} ${direction}: ${why}`); continue; }
          const from = (await readFocus(page, s)).item!;
          await step(page, s, from, direction, run);
          ran++;
        }
      }
      report(s, 'coverage', [
        `${visible.length} on screen, ${visible.length - unreachable.length} reached by keys, `
          + `${reached.filter((id) => !want.has(id)).length} more scrolled into view, search ${searchPairs} key presses (${presses} of the ${SEARCH_PRESSES} budget)`,
        `sweep ${ran} key x element pairs over ${picked.length} elements, ${run.skipped.length} skipped`,
        ...run.skipped.map((k) => `skipped ${k}`),
        ...[...run.allowed].map((a) => `allowed ${a}`),
      ]);
      expect(ran, 'no key ran from a placed element').toBeGreaterThan(0);
      expectClean(s, run, errors, true);
    });

    if (s.check) {
      test(`${s.name}'s own rules`, async ({ page }) => {
        const errors = watchErrors(page);
        await seed(page);
        await s.seed?.(page);
        await opened(page, s);
        await s.check!(page);
        expect(errors, `${s.name}: page and console errors`).toEqual([]);
      });
    }

    // The per-key sweep covers the legacy engine; the walk adds no
    // engine-specific path, so chromium-53-simulation drops @walk.
    test(`a seeded keyboard-only walk on ${s.name}`, { tag: ['@sweep', '@walk'] }, async ({ page }) => {
      test.setTimeout(240_000);
      const errors = watchErrors(page);
      await seed(page);
      await s.seed?.(page);
      await opened(page, s);
      const run = newRun();
      const random = seededRandom(11);
      for (let i = 0; i < WALK_PRESSES; i++) {
        const focus = await leaveTabBar(page, s);
        if (focus.kind !== 'item') {
          run.violations.push({ invariant: 'A', from: '<walk>', direction: '-', detail: `step ${i}: ${focus.kind} ${focus.owner}` });
          break;
        }
        const direction = DIRECTIONS[Math.floor(random() * DIRECTIONS.length)];
        await step(page, s, focus.item!, direction, run);
      }
      report(s, 'walk', [`${run.pairs} key presses`, ...[...run.allowed].map((a) => `allowed ${a}`)]);
      expectClean(s, run, errors, false);
    });
  });
}
