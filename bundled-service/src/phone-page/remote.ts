// The Remote and Search tabs. The TV owns every decision; this page sends
// one command per press and shows the state the TV publishes. Text from the
// TV is untrusted and only ever set through textContent.
import type {
  CompanionChannelRow,
  CompanionCommand,
  CompanionProgramRow,
  CompanionReply,
  CompanionResults,
  CompanionState,
  CompanionTitleRow,
  CompanionTrack,
  NavSection,
  RemoteAction,
  StateSnapshot,
  VolumeAction,
  VolumeStatus,
} from '../shared/companion';
import { authenticatedUrl, rejectSetupToken, setupToken } from './auth';
import { byId, clear, el } from './dom';
import { ASK_TIMEOUT_MS, COMMAND_TIMEOUT_MS, STATE_WAIT_MS } from '../shared/companion';
import { ROUTES } from '../shared/routes';
import { locale, tr, type MessageKey } from './i18n';

type Tab = 'remote' | 'search' | 'setup';
type Connection = 'connecting' | 'connected' | 'disconnected';
type SearchState = { phase: 'idle' | 'loading' | 'shown'; results: CompanionResults | null };
// One AI request and what came of it, kept for the page's life.
interface Turn {
  query: string;
  // Why the TV said no, where that is the TV's state and not the AI's reading.
  refused?: MessageKey | null;
  // The sound a volume change left.
  volume?: VolumeStatus | null;
  phase: 'loading' | 'failed' | 'shown';
  limit: boolean;
  done: CompanionReply['done'] | null;
  results: CompanionResults | null;
  reasons: Record<string, string> | null;
  // A failed request still shows the plain results, as on the TV.
  fallback: CompanionResults | null;
  undone: boolean;
  // The TV couldn't be reached, so there are no plain results to fall back to.
  unreached: boolean;
  sent: boolean;
  askedAt: number;
  node: HTMLElement | null;
}

const REPEAT_DELAY_MS = 450;
const REPEAT_EVERY_MS = 160;
const RETRY_MS = 3000;
const SEARCH_DELAY_MS = 350;
const MAX_TURNS = 20;
// Just past the service's own limits, so the phone hears the service's
// answer, and a request to a TV gone without a word still ends.
const WAIT_MARGIN_MS = 5000;
const ASK_WAIT_MS = ASK_TIMEOUT_MS + WAIT_MARGIN_MS;
const POLL_WAIT_MS = STATE_WAIT_MS + WAIT_MARGIN_MS;
const COMMAND_WAIT_MS = COMMAND_TIMEOUT_MS + WAIT_MARGIN_MS;
// How long to check the TV is back before sending it a request.
const PROBE_WAIT_MS = 8000;
const MAX_QUEUED_KEYS = 3;
// The TV forgets a phone that sent nothing for ten minutes; say hello well before.
const HELLO_EVERY_MS = 4 * 60 * 1000;
const TOAST_MS = 3000;
const REPEATING: RemoteAction[] = ['up', 'down', 'left', 'right', 'channel_up', 'channel_down'];
const TAB_COOKIE = 'iptv_setup_tab';

const appTabs = byId('app-tabs');
const tabList = appTabs.querySelector<HTMLElement>('.app-tab-list')!;
const tabIndicator = byId('app-tab-indicator');
const remoteCard = byId('remote-card');
const aiStatus = byId('ai-status');
const searchCard = byId('search-card');
const searchDock = byId('search-dock');
const setupCard = byId('setup-card');
const nowCard = byId('now-card');
const nowKind = byId('now-kind');
const nowTitle = byId('now-title');
const nowDetail = byId('now-detail');
const audioPill = byId<HTMLButtonElement>('audio-pill');
const subtitlePill = byId<HTMLButtonElement>('subtitle-pill');
const audioCurrent = byId('audio-current');
const subtitleCurrent = byId('subtitle-current');
const trackMenu = byId('track-menu');
const playPauseLabel = byId('play-pause-label');
const muteKey = byId<HTMLButtonElement>('mute-key');
const muteLabel = byId('mute-label');
const volumeLevel = byId('volume-level');
const searchForm = byId<HTMLFormElement>('search-form');
const searchInput = byId<HTMLInputElement>('search-input');
const searchNote = byId('search-note');
const searchStart = byId('search-start');
const aiThread = byId('ai-thread');
const searchResults = byId('search-results');
const aiSetupHint = byId<HTMLButtonElement>('ai-setup-hint');
const aiTurnOnHint = byId('ai-turn-on-hint');
const toast = byId('phone-toast');

let currentTab: Tab = savedTab();
let tvState: CompanionState | null = null;
let stateVersion = -1;
let connection: Connection = 'connecting';
let tokenRejected = false;
let pollGeneration = 0;
let polling = false;
let volumeState: VolumeStatus | null = null;
let openTracks: '' | 'audio' | 'subtitles' = '';
let keyQueue: Promise<void> = Promise.resolve();
let refreshSetup: () => void = () => {};
// Whether the TV has an AI server set up, or null before Setup has heard.
let aiConfigured: () => boolean | null = () => null;
let queuedKeys = 0;
let searchSeq = 0;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let searchState: SearchState = { phase: 'idle', results: null };
let turns: Turn[] = [];
let toastTimer: ReturnType<typeof setTimeout> | null = null;

const ignore = (): void => { /* the notice or a toast says it */ };

// Gives up on a request after `ms`, as on a lost connection.
function fetchWithin(url: string, init: RequestInit, ms: number): Promise<Response> {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  if (controller) init.signal = controller.signal;
  return new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (controller) controller.abort();
      reject(new Error('timeout'));
    }, ms);
    fetch(url, init).then((response) => {
      clearTimeout(timer);
      resolve(response);
    }, (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function companionCommand(command: CompanionCommand, waitMs = COMMAND_WAIT_MS): Promise<CompanionReply> {
  const sent = setupToken();
  return fetchWithin(authenticatedUrl(ROUTES.companionCommand), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
  }, waitMs).then((response) => {
    if (response.status === 403) {
      rejectSetupToken(sent);
      const current = setupToken();
      // Refused an older token than the page holds now: send it again.
      if (current && current !== sent) return companionCommand(command, waitMs);
      setConnection('disconnected');
      tokenRejected = !current;
      throw new Error('forbidden');
    }
    return response.json().then((data: CompanionReply) => {
      if (!response.ok) throw new Error((data && data.error) || `HTTP ${response.status}`);
      setConnection('connected');
      return data;
    });
  }, () => {
    setConnection('disconnected');
    throw new Error(UNREACHABLE);
  });
}

// The error of a request that never reached the TV or never came back.
const UNREACHABLE = 'unreachable';
// A poll refused for an older token than the page holds now.
const STALE = 'stale';

function setConnection(state: Connection): void {
  if (connection === state) return;
  connection = state;
  renderConnection();
}

// Once the TV is gone for good, requests still waiting their turn fail
// rather than wait on it; one lost command alone may be a blip.
function failQueuedTurns(): void {
  let failed: Turn | null = null;
  turns.forEach((turn) => {
    if (turn.phase !== 'loading' || turn.sent) return;
    turn.phase = 'failed';
    turn.unreached = true;
    failed = turn;
    if (turn.node) renderTurn(turn);
  });
  if (failed) announce(turnSummary(failed));
}

function renderConnection(): void {
  for (const notice of [byId('remote-notice'), byId('search-notice')]) {
    notice.hidden = connection !== 'disconnected';
    clear(notice);
    notice.appendChild(el('strong', '', tr('tvDisconnected')));
    notice.appendChild(document.createTextNode(tr('reconnectHint')));
  }
}

function selectTab(tab: Tab): void {
  // iOS keeps the keyboard up for a focused field that gets hidden.
  const focused = document.activeElement as HTMLElement | null;
  if (focused && focused.blur && !cardOf(tab).contains(focused) && [remoteCard, searchCard, setupCard].some(card => card.contains(focused))) {
    focused.blur();
  }
  currentTab = tab;
  appTabs.querySelectorAll('[data-tab]').forEach((button) => {
    button.setAttribute('aria-selected', button.getAttribute('data-tab') === tab ? 'true' : 'false');
  });
  placeIndicator(tab);
  remoteCard.hidden = tab !== 'remote';
  searchCard.hidden = tab !== 'search';
  setupCard.hidden = tab !== 'setup';
  closeTracks();
  if (tab === 'setup') {
    refreshSetup();
    return;
  }
  startCompanion();
  if (tab === 'search') renderSearch();
}

// The page opens on the tab used last, and on Setup the first time.
function savedTab(): Tab {
  const match = new RegExp(`(?:^|;\\s*)${TAB_COOKIE}=(remote|search|setup)(?:;|$)`).exec(document.cookie || '');
  return match ? match[1] as Tab : 'setup';
}

function saveTab(tab: Tab): void {
  document.cookie = `${TAB_COOKIE}=${tab}; Path=/; Max-Age=31536000; SameSite=Lax`;
}

function startCompanion(): void {
  if (tokenRejected) return;
  pollState();
  companionCommand({ type: 'hello' }).catch(ignore);
  if (currentTab === 'remote') refreshVolume();
}

function pageHidden(): boolean {
  return document.visibilityState === 'hidden';
}

function pollState(): void {
  if (polling || !setupToken()) return;
  polling = true;
  const generation = ++pollGeneration;
  const next = (): void => {
    if (generation !== pollGeneration || currentTab === 'setup' || pageHidden() || tokenRejected) {
      polling = false;
      return;
    }
    const path = ROUTES.companionState + (stateVersion >= 0 ? `?since=${stateVersion}` : '');
    const sent = setupToken();
    fetchWithin(authenticatedUrl(path), {}, POLL_WAIT_MS).then((response) => {
      if (response.status === 403) {
        rejectSetupToken(sent);
        const current = setupToken();
        tokenRejected = !current;
        throw new Error(current && current !== sent ? STALE : 'forbidden');
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json() as Promise<StateSnapshot>;
    }).then((data) => {
      if (generation !== pollGeneration) return;
      // Back after the TV app was away: it forgot this phone, so say hello again.
      if (connection === 'disconnected') {
        setConnection('connected');
        companionCommand({ type: 'hello' }).catch(ignore);
      }
      if (data && typeof data.version === 'number') stateVersion = data.version;
      if (data && data.state) {
        // The search box sends to the AI or searches, as the TV's setting says.
        const aiTurned = !!(tvState && tvState.ai) !== !!data.state.ai;
        tvState = data.state;
        setConnection('connected');
        renderRemote();
        if (currentTab === 'search' && (searchState.phase === 'idle' || aiTurned)) renderSearch();
      }
      next();
    }).catch((error: Error) => {
      if (generation !== pollGeneration) return;
      polling = false;
      if (error.message === STALE) {
        pollState();
        return;
      }
      setConnection('disconnected');
      failQueuedTurns();
      if (!tokenRejected) setTimeout(pollState, RETRY_MS);
    });
  };
  next();
}

document.addEventListener('visibilitychange', () => {
  if (!pageHidden() && currentTab !== 'setup' && !appTabs.hidden) startCompanion();
});

appTabs.addEventListener('click', (event) => {
  const button = (event.target as Element).closest('[data-tab]');
  if (!button) return;
  if (finishSettle) finishSettle();
  tap();
  const tab = button.getAttribute('data-tab') as Tab;
  saveTab(tab);
  selectTab(tab);
});

// iOS shows :active only on pages that listen for touches.
document.addEventListener('touchstart', () => { /* enables :active */ }, { passive: true });

const TABS: Tab[] = ['remote', 'search', 'setup'];
// Safari's back and forward swipes start at the screen's edges.
const SWIPE_EDGE_PX = 24;
// Movement before a touch counts as a swipe or a scroll.
const SWIPE_DECIDE_PX = 10;
const SWIPE_GAP_PX = 16;
// A quick flick switches with less distance.
const FLICK_PX_PER_MS = 0.5;
const SETTLE_MS = 250;

function tabButton(tab: Tab): HTMLElement {
  return appTabs.querySelector<HTMLElement>(`[data-tab="${tab}"]`)!;
}

// The selected-tab highlight, on `from` or `progress` of the way to `to`.
function placeIndicator(from: Tab, to: Tab | null = null, progress = 0): void {
  const a = tabButton(from);
  const b = to ? tabButton(to) : a;
  const left = a.offsetLeft + (b.offsetLeft - a.offsetLeft) * progress;
  const width = a.offsetWidth + (b.offsetWidth - a.offsetWidth) * progress;
  tabIndicator.style.transform = `translateX(${left}px)`;
  tabIndicator.style.width = `${width}px`;
}

window.addEventListener('resize', () => placeIndicator(currentTab));

function cardOf(tab: Tab): HTMLElement {
  return tab === 'remote' ? remoteCard : tab === 'search' ? searchCard : setupCard;
}

function scrollsSideways(target: Element | null): boolean {
  for (let el = target; el && el !== document.body; el = el.parentElement) {
    const overflow = getComputedStyle(el).overflowX;
    if ((overflow === 'auto' || overflow === 'scroll') && el.scrollWidth > el.clientWidth) return true;
  }
  return false;
}

function reducedMotion(): boolean {
  return !window.matchMedia || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

interface Drag {
  x: number;
  y: number;
  // Whether the touch is a swipe, a scroll (false), or not yet known.
  sideways: boolean | null;
  dx: number;
  lastX: number;
  lastTime: number;
  speed: number;
  // The card's top on the page and the neighbor's on screen.
  top: number;
  neighborTop: number;
  width: number;
  neighbor: Tab | null;
}

let drag: Drag | null = null;
// Ends a settling swipe at once, for a tap that comes before it does.
let finishSettle: (() => void) | null = null;

// The fixed search dock follows its card, which moves by `left` because a
// transform would make the card the dock's containing block.
function place(tab: Tab, offset: number): void {
  const card = cardOf(tab);
  if (card.style.position === 'absolute') {
    // The neighbor is centered on the screen, as the cards are.
    card.style.left = `${offset + window.innerWidth / 2}px`;
  } else {
    card.style.position = 'relative';
    card.style.left = `${offset}px`;
  }
  if (tab === 'search') searchDock.style.transform = `translateX(calc(-50% + ${offset}px))`;
}

function showNeighbor(current: Drag, tab: Tab | null): void {
  if (current.neighbor === tab) return;
  if (current.neighbor) releaseCard(current.neighbor, true);
  current.neighbor = tab;
  if (!tab) return;
  const card = cardOf(tab);
  card.hidden = false;
  card.style.position = 'absolute';
  card.style.top = `${current.neighborTop + window.scrollY}px`;
  card.style.width = `${current.width}px`;
  card.style.marginLeft = `${-current.width / 2}px`;
  card.style.transform = '';
}

function releaseCard(tab: Tab, hide: boolean): void {
  const card = cardOf(tab);
  for (const name of ['position', 'top', 'left', 'width', 'marginLeft', 'transition'] as const) card.style[name] = '';
  if (tab === 'search') {
    searchDock.style.transform = '';
    searchDock.style.transition = '';
  }
  if (hide) card.hidden = true;
}

// Where the neighbor sits when the current card is at `offset`: on the side
// the drag pulls it in from.
function neighborOffset(current: Drag, offset: number): number {
  return offset + (current.dx < 0 ? 1 : -1) * (current.width + SWIPE_GAP_PX);
}

function follow(current: Drag): void {
  const index = TABS.indexOf(currentTab);
  const next = TABS[index + (current.dx < 0 ? 1 : -1)] || null;
  showNeighbor(current, current.dx === 0 ? null : next);
  // Past the first or last tab, the card only gives a little.
  const dx = next ? current.dx : current.dx / 3;
  place(currentTab, dx);
  if (next && current.neighbor) {
    place(next, neighborOffset(current, dx));
    placeIndicator(currentTab, next, Math.min(1, Math.abs(dx) / (current.width + SWIPE_GAP_PX)));
  } else {
    placeIndicator(currentTab);
  }
}

// Returns whether the swipe changes the tab.
function settle(current: Drag): boolean {
  tabList.classList.remove('dragging');
  const target = current.neighbor;
  const go = !!target && (Math.abs(current.dx) > current.width / 3
    || (Math.abs(current.dx) > SWIPE_DECIDE_PX * 3 && current.speed > FLICK_PX_PER_MS
      && (current.speed > 0) === (current.dx < 0)));
  const from = currentTab;
  const finish = (): void => {
    finishSettle = null;
    document.documentElement.style.overflowX = '';
    releaseCard(from, false);
    if (target) releaseCard(target, !go);
    if (!go || !target) {
      placeIndicator(from);
      return;
    }
    // Keep the new tab where it showed while it slid in.
    const scroll = current.top - current.neighborTop;
    saveTab(target);
    selectTab(target);
    window.scrollTo(0, Math.max(0, scroll));
  };
  if (reducedMotion() || (!go && current.dx === 0)) {
    finish();
    return go;
  }
  finishSettle = finish;
  const end = go ? (current.dx < 0 ? -1 : 1) * (current.width + SWIPE_GAP_PX) : 0;
  const cards = target ? [from, target] : [from];
  for (const tab of cards) {
    const card = cardOf(tab);
    card.style.transition = `left ${SETTLE_MS}ms ease-out`;
    if (tab === 'search') searchDock.style.transition = `transform ${SETTLE_MS}ms ease-out`;
  }
  place(from, end);
  if (target) place(target, neighborOffset(current, end));
  placeIndicator(from, go ? target : null, go ? 1 : 0);
  setTimeout(() => {
    if (finishSettle === finish) finish();
  }, SETTLE_MS);
  return go;
}

document.addEventListener('touchstart', (event) => {
  // A second finger ends a swipe under way.
  const previous = drag;
  drag = null;
  if (previous && previous.sideways) settle(previous);
  if (finishSettle || appTabs.hidden || event.touches.length !== 1) return;
  const touch = event.touches[0];
  const target = event.target as Element;
  if (touch.clientX < SWIPE_EDGE_PX || touch.clientX > window.innerWidth - SWIPE_EDGE_PX) return;
  // Zoomed in, a sideways drag pans the page.
  if (window.visualViewport && window.visualViewport.scale > 1.01) return;
  if (target.closest('[data-press], input, textarea, select, .language-menu') || scrollsSideways(target)) return;
  const rect = cardOf(currentTab).getBoundingClientRect();
  drag = {
    x: touch.clientX,
    y: touch.clientY,
    sideways: null,
    dx: 0,
    lastX: touch.clientX,
    lastTime: Date.now(),
    speed: 0,
    top: rect.top + window.scrollY,
    // The neighbor shows from the top of the screen once the card has scrolled up.
    neighborTop: Math.max(rect.top, SWIPE_GAP_PX),
    width: rect.width || window.innerWidth,
    neighbor: null,
  };
}, { passive: true });

document.addEventListener('touchmove', (event) => {
  const current = drag;
  if (!current) return;
  if (event.touches.length !== 1) {
    drag = null;
    settle(current);
    return;
  }
  const touch = event.touches[0];
  const dx = touch.clientX - current.x;
  const dy = touch.clientY - current.y;
  if (current.sideways === null) {
    if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_DECIDE_PX) return;
    // A scroll the browser already began can't be taken over.
    current.sideways = Math.abs(dx) > Math.abs(dy) && event.cancelable;
    if (!current.sideways) {
      drag = null;
      return;
    }
    document.documentElement.style.overflowX = 'hidden';
    tabList.classList.add('dragging');
    closeTracks();
  }
  event.preventDefault();
  const now = Date.now();
  if (now > current.lastTime) current.speed = (current.lastX - touch.clientX) / (now - current.lastTime);
  current.lastX = touch.clientX;
  current.lastTime = now;
  current.dx = dx;
  follow(current);
}, { passive: false });

// A finger held still before lifting is no flick.
const FLICK_HOLD_MS = 80;

function endDrag(): void {
  const current = drag;
  drag = null;
  if (!current || !current.sideways) return;
  if (Date.now() - current.lastTime > FLICK_HOLD_MS) current.speed = 0;
  if (settle(current)) tap();
}

document.addEventListener('touchend', endDrag, { passive: true });
document.addEventListener('touchcancel', endDrag, { passive: true });

// iOS has no vibrate, but toggling a native switch taps the Taptic Engine
// (iOS 18). The switch stays hidden; its clicks stop at its label.
let hapticSwitch: HTMLLabelElement | null = null;

function iosTap(): void {
  if (!hapticSwitch) {
    hapticSwitch = el('label', 'haptic-switch');
    hapticSwitch.hidden = true;
    hapticSwitch.setAttribute('aria-hidden', 'true');
    const input = el('input', '');
    input.type = 'checkbox';
    input.tabIndex = -1;
    input.setAttribute('switch', '');
    hapticSwitch.appendChild(input);
    hapticSwitch.addEventListener('click', event => event.stopPropagation());
    document.body.appendChild(hapticSwitch);
  }
  hapticSwitch.click();
}

// Android buzzes as a key goes down. iOS has no vibrate and taps only on a
// gesture it trusts, so its keys tap as the finger lifts.
function vibrate(): void {
  if (!('vibrate' in navigator)) return;
  try {
    navigator.vibrate(8);
  } catch {
    // Not allowed here.
  }
}

// Feedback for a click or a finished gesture, on either phone.
function tap(): void {
  if ('vibrate' in navigator) vibrate();
  else iosTap();
}

function flash(key: MessageKey): void {
  toast.textContent = tr(key);
  toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, TOAST_MS);
}

// A command whose refusal the phone explains; a dropped connection shows in the notice.
// `unavailable`: what to say where the TV has it no more, as a catch-up the archive lacks.
function act(command: CompanionCommand, unavailable: MessageKey = 'unavailable'): Promise<CompanionReply> {
  return companionCommand(command).then((data) => {
    if (!data || !data.ok) {
      const error = data && data.error;
      flash(error === 'busy' ? 'tvBusy' : error === 'unavailable' ? unavailable
        : error === 'missing' || error === 'ended' || error === 'idle' ? 'unavailable' : 'tvNoReply');
    }
    return data;
  }, (error: unknown) => {
    if (connection !== 'disconnected') flash('tvNoReply');
    throw error;
  });
}

setInterval(() => {
  if (!pageHidden() && currentTab !== 'setup' && !appTabs.hidden && !tokenRejected) {
    companionCommand({ type: 'hello' }).catch(ignore);
  }
}, HELLO_EVERY_MS);

// Presses go out in order; a backlog drops repeats rather than lag behind.
function sendKey(action: RemoteAction): void {
  if (queuedKeys >= MAX_QUEUED_KEYS) return;
  vibrate();
  queuedKeys += 1;
  keyQueue = keyQueue
    .then(() => companionCommand({ type: 'key', action }).then(ignore, ignore))
    .then(() => { queuedKeys -= 1; });
}

function bindPress(target: HTMLButtonElement, fire: () => void, repeat: boolean): void {
  // Fires on touch-down, so a swipe must not start here.
  target.setAttribute('data-press', '');
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pressing = false;
  const stop = (event: Event): void => {
    if (timer) clearTimeout(timer);
    timer = null;
    target.classList.remove('pressed');
    const lifted = pressing && (event.type === 'pointerup' || event.type === 'touchend' || event.type === 'mouseup');
    pressing = false;
    if (lifted && !('vibrate' in navigator)) iosTap();
  };
  const start = (event: MouseEvent | TouchEvent): void => {
    if (('button' in event && event.button > 0) || target.disabled) return;
    event.preventDefault();
    stop(event);
    pressing = true;
    target.classList.add('pressed');
    fire();
    if (!repeat) return;
    const loop = (): void => {
      fire();
      timer = setTimeout(loop, REPEAT_EVERY_MS);
    };
    timer = setTimeout(loop, REPEAT_DELAY_MS);
  };
  if (window.PointerEvent) {
    target.addEventListener('pointerdown', start);
    for (const type of ['pointerup', 'pointerleave', 'pointercancel']) target.addEventListener(type, stop);
  } else {
    target.addEventListener('touchstart', start);
    target.addEventListener('mousedown', start);
    for (const type of ['touchend', 'touchcancel', 'mouseup', 'mouseleave']) target.addEventListener(type, stop);
  }
  // A keyboard or switch control press arrives as a click alone.
  target.addEventListener('click', (event) => {
    if (event.detail === 0 && !target.disabled) fire();
  });
  target.addEventListener('contextmenu', event => event.preventDefault());
}

remoteCard.querySelectorAll<HTMLButtonElement>('[data-key]').forEach((button) => {
  const action = button.getAttribute('data-key') as RemoteAction;
  bindPress(button, () => sendKey(action), REPEATING.indexOf(action) >= 0);
});

bindPress(remoteCard.querySelector<HTMLButtonElement>('[data-command="play-pause"]')!, () => {
  vibrate();
  act({ type: 'play-pause' }).catch(ignore);
}, false);

function applyVolume(action: VolumeAction): void {
  vibrate();
  companionCommand({ type: 'volume', action }).then((data) => {
    if (!data || !data.volume) return;
    volumeState = data.volume;
    renderVolume();
  }).catch(ignore);
}

function refreshVolume(): void {
  companionCommand({ type: 'volume', action: 'status' }).then((data) => {
    volumeState = data && data.volume ? data.volume : null;
    renderVolume();
  }).catch(ignore);
}

remoteCard.querySelectorAll<HTMLButtonElement>('[data-volume]').forEach((button) => {
  bindPress(button, () => applyVolume(button.getAttribute('data-volume') as VolumeAction), true);
});
bindPress(muteKey, () => applyVolume(volumeState && volumeState.muted ? 'unmute' : 'mute'), false);

remoteCard.querySelector('.quick-nav')!.addEventListener('click', (event) => {
  const button = (event.target as Element).closest<HTMLButtonElement>('[data-section]');
  if (!button || button.disabled) return;
  tap();
  act({ type: 'section', section: button.getAttribute('data-section') as NavSection }).catch(ignore);
});

function closeTracks(): void {
  openTracks = '';
  trackMenu.hidden = true;
  for (const pill of [audioPill, subtitlePill]) pill.setAttribute('aria-expanded', 'false');
}

for (const pill of [audioPill, subtitlePill]) {
  pill.addEventListener('click', () => {
    const kind = pill.getAttribute('data-tracks') as 'audio' | 'subtitles';
    if (openTracks === kind) {
      closeTracks();
      return;
    }
    closeTracks();
    openTracks = kind;
    pill.setAttribute('aria-expanded', 'true');
    renderTracks();
  });
}

trackMenu.addEventListener('click', (event) => {
  const option = (event.target as Element).closest<HTMLButtonElement>('[data-index]');
  if (!option || option.disabled) return;
  const index = Number(option.getAttribute('data-index'));
  const command: CompanionCommand = openTracks === 'audio'
    ? { type: 'audio-track', index }
    : { type: 'subtitle-track', index };
  tap();
  closeTracks();
  act(command).catch(ignore);
});

function activeTrack(list: CompanionTrack[]): CompanionTrack | null {
  return list.find(track => track.active) ?? null;
}

function trackOption(label: string, index: number, active: boolean, available: boolean): HTMLButtonElement {
  const option = el('button', 'track-option');
  option.type = 'button';
  option.setAttribute('role', 'menuitemradio');
  option.setAttribute('aria-checked', active ? 'true' : 'false');
  option.setAttribute('data-index', String(index));
  option.disabled = !available;
  option.appendChild(el('span', '', label));
  if (active) option.appendChild(el('span', '', '✓'));
  return option;
}

function renderTracks(): void {
  clear(trackMenu);
  if (!openTracks || !tvState) {
    trackMenu.hidden = true;
    return;
  }
  const list = openTracks === 'audio' ? tvState.audio || [] : tvState.subtitles || [];
  if (openTracks === 'subtitles') trackMenu.appendChild(trackOption(tr('subtitlesOff'), -1, !activeTrack(list), true));
  for (const track of list) {
    trackMenu.appendChild(trackOption(track.label, track.index, track.active, track.available !== false));
  }
  trackMenu.hidden = false;
}

function renderVolume(): void {
  const available = !!(volumeState && volumeState.available);
  const level = volumeState ? volumeState.volume : null;
  volumeLevel.hidden = !available || typeof level !== 'number';
  if (!volumeLevel.hidden && level !== null) volumeLevel.textContent = tr('volumeLevel', { level });
  const muted = available && !!volumeState && volumeState.muted === true;
  muteKey.setAttribute('aria-pressed', muted ? 'true' : 'false');
  muteLabel.textContent = tr(muted ? 'unmute' : 'mute');
}

function renderRemote(): void {
  const playing = tvState ? tvState.playing : null;
  nowCard.classList.toggle('idle', !playing);
  nowKind.hidden = !playing || (playing.kind !== 'live' && playing.kind !== 'catchup');
  if (playing && !nowKind.hidden) {
    nowKind.setAttribute('data-kind', playing.kind);
    nowKind.textContent = tr(playing.kind === 'live' ? 'kindLive' : 'kindCatchup');
  }
  nowTitle.textContent = playing ? playing.title || '—' : tr('nothingPlaying');
  nowDetail.hidden = !playing || !playing.detail;
  nowDetail.textContent = playing && playing.detail ? playing.detail : '';
  const audio = playing && tvState ? tvState.audio : [];
  const subtitles = playing && tvState ? tvState.subtitles : [];
  const audioActive = activeTrack(audio);
  const subtitleActive = activeTrack(subtitles);
  audioCurrent.textContent = audioActive ? audioActive.label : '—';
  subtitleCurrent.textContent = subtitleActive ? subtitleActive.label : playing ? tr('subtitlesOff') : '—';
  audioPill.disabled = audio.length < 2;
  subtitlePill.disabled = subtitles.length === 0;
  if ((openTracks === 'audio' && audio.length < 2) || (openTracks === 'subtitles' && !subtitles.length)) closeTracks();
  else if (openTracks) renderTracks();
  playPauseLabel.textContent = tr(playing && playing.paused ? 'play' : 'pause');
  remoteCard.querySelectorAll<HTMLButtonElement>('[data-section]').forEach((button) => {
    const section = button.getAttribute('data-section');
    button.classList.toggle('active', !!tvState && tvState.section === section);
    button.disabled = (section === 'movies' || section === 'series') && !!tvState && !tvState.catalog;
  });
}

// ---- Search ----

function clockLabel(ms: number): string {
  return new Date(ms).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
}

function timeLabel(ms: number): string {
  const date = new Date(ms);
  if (date.toDateString() === new Date().toDateString()) return clockLabel(ms);
  return `${date.toLocaleDateString(locale(), { weekday: 'short' })} ${clockLabel(ms)}`;
}

// The day, where it isn't today, said once at the start.
function rangeLabel(start: number, stop: number): string {
  return `${timeLabel(start)} – ${new Date(start).toDateString() === new Date(stop).toDateString() ? clockLabel(stop) : timeLabel(stop)}`;
}

function resultRow(
  title: string,
  detail: string,
  actionText: string,
  done: boolean,
  onAction: (button: HTMLButtonElement) => void,
  poster?: string,
): HTMLDivElement {
  const row = el('div', 'result-row');
  if (poster !== undefined) {
    if (poster) {
      const img = el('img', 'result-poster');
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.src = poster;
      img.onerror = () => img.removeAttribute('src');
      row.appendChild(img);
    } else {
      row.appendChild(el('div', 'result-poster'));
    }
  }
  const text = el('div', 'result-text');
  text.appendChild(el('div', 'result-title', title));
  if (detail) text.appendChild(el('div', 'result-detail', detail));
  row.appendChild(text);
  const action = el('button', `result-action${done ? ' done' : ''}`, actionText);
  action.type = 'button';
  action.addEventListener('click', () => {
    tap();
    onAction(action);
  });
  row.appendChild(action);
  return row;
}

// What the AI can do, one tap to ask: find, remind, pick a title, tune by
// number, go back.
function askExamples(catalog: boolean): HTMLElement {
  const keys: MessageKey[] = ['askExampleSports', 'askExampleRemind'];
  if (catalog) keys.push('askExampleMovie');
  keys.push('askExampleChannel', 'askExampleBack');
  const wrap = el('section', 'result-section');
  wrap.appendChild(el('h2', 'result-heading', tr('askExamples')));
  const list = el('div', 'ask-examples');
  for (const key of keys) {
    const chip = el('button', 'ask-example', tr(key));
    chip.type = 'button';
    chip.addEventListener('click', () => {
      tap();
      runAsk(tr(key));
    });
    list.appendChild(chip);
  }
  wrap.appendChild(list);
  return wrap;
}

function resultSection(heading: string, rows: HTMLElement[]): HTMLElement {
  const wrap = el('section', 'result-section');
  wrap.appendChild(el('h2', 'result-heading', heading));
  for (const row of rows) wrap.appendChild(row);
  return wrap;
}

// A row the TV said it has no more, its entry or program gone or replaced
// since: the button would fail the same way again, so it stays disabled,
// also when its turn rendered anew before the reply or renders later.
// `button`: the row's button on the page now.
type Gone = { gone?: boolean; button?: HTMLButtonElement };

function markGone(row: object, button: HTMLButtonElement, data: CompanionReply | undefined): void {
  if (!data || data.ok || data.error !== 'missing') return;
  const shown = row as Gone;
  shown.gone = true;
  button.disabled = true;
  if (shown.button) shown.button.disabled = true;
}

function disabledIfGone(element: HTMLDivElement, row: object): HTMLDivElement {
  const button = element.querySelector<HTMLButtonElement>('.result-action');
  if (!button) return element;
  const shown = row as Gone;
  shown.button = button;
  if (shown.gone) button.disabled = true;
  return element;
}

// Tunes a row's entry, on the list place it was offered for where it has one.
function tuneRow(row: { key: string; cid: string; index?: number }): CompanionCommand {
  return typeof row.index === 'number'
    ? { type: 'play-channel', key: row.key, cid: row.cid, index: row.index }
    : { type: 'play-channel', key: row.key, cid: row.cid };
}

function channelRows(list: CompanionChannelRow[]): HTMLElement[] {
  return list.map(channel => disabledIfGone(resultRow(channel.name, channel.detail, tr('playChannel'), false, (button) => {
    act(tuneRow(channel)).then(data => markGone(channel, button, data)).catch(ignore);
  }), channel));
}

// Which program a row stands for, which of those starting together it is,
// and which list place of its stream it is on.
function programOf(program: CompanionProgramRow): { cid: string; pid: string; ordinal?: number; index?: number } {
  return {
    cid: program.cid,
    pid: program.pid,
    ...(program.ordinal ? { ordinal: program.ordinal } : {}),
    ...(typeof program.index === 'number' ? { index: program.index } : {}),
  };
}

function programRows(list: CompanionProgramRow[]): HTMLElement[] {
  return list.map((program) => {
    const detail = `${program.live ? tr('liveNow') : timeLabel(program.start)} · ${program.channel}`;
    // Aired: catch-up plays it, or else its channel plays live.
    if (program.aired) {
      return disabledIfGone(resultRow(program.title, detail, tr(program.replay ? 'playCatchup' : 'playChannel'), false, (button) => {
        act(program.replay ? { type: 'replay', key: program.key, start: program.start, ...programOf(program) }
          : tuneRow(program), 'catchupUnavailable').then((data) => {
          markGone(program, button, data);
          // The archive lacks it: the row plays the channel live from now on.
          if (!program.replay || !data || data.ok || data.error !== 'unavailable') return;
          program.replay = false;
          button.textContent = tr('playChannel');
        }).catch(ignore);
      }), program);
    }
    const actionText = program.live ? tr('playChannel') : tr(program.reminder ? 'reminderSet' : 'setReminder');
    return disabledIfGone(resultRow(program.title, detail, actionText, !program.live && program.reminder, (button) => {
      // On air, the row tunes its channel's entry, whichever program airs there by now.
      if (program.live) {
        act(tuneRow(program)).then(data => markGone(program, button, data)).catch(ignore);
        return;
      }
      // A set reminder is only ever removed, even if its program has started since.
      act(program.reminder ? { type: 'unremind', key: program.key, start: program.start }
        : { type: 'program', key: program.key, start: program.start, ...programOf(program) }).then((data) => {
        markGone(program, button, data);
        if (!data || !data.ok) return;
        program.reminder = data.reminder === true;
        button.textContent = tr(program.reminder ? 'reminderSet' : 'setReminder');
        button.classList.toggle('done', program.reminder);
      }).catch(ignore);
    }), program);
  });
}

function titleRows(list: CompanionTitleRow[], reasons: Record<string, string> | null): HTMLElement[] {
  return list.map((item) => {
    const parts = [tr(item.kind === 'series' ? 'seriesLabel' : 'movieLabel')];
    if (item.year) parts.push(String(item.year));
    if (item.genre) parts.push(item.genre);
    const row = resultRow(item.name, parts.join(' · '), tr(item.kind === 'series' ? 'openOnTv' : 'playOnTv'), false, () => {
      act({ type: 'open-title', kind: item.kind, id: item.id }).catch(ignore);
    }, item.poster || '');
    const reason = reasons && reasons[`${item.kind}:${item.id}`];
    if (reason) row.querySelector('.result-text')!.appendChild(el('div', 'result-reason', reason));
    return row;
  });
}

function appendResults(target: HTMLElement, results: CompanionResults, reasons: Record<string, string> | null): void {
  if (results.channels && results.channels.length) {
    target.appendChild(resultSection(tr('resultsChannels'), channelRows(results.channels)));
  }
  if (results.programs && results.programs.length) {
    target.appendChild(resultSection(tr('resultsPrograms'), programRows(results.programs)));
  }
  if (results.titles && results.titles.length) {
    target.appendChild(resultSection(tr(reasons ? 'aiPicks' : 'resultsTitles'), titleRows(results.titles, reasons)));
  }
}

function hasResults(results: CompanionResults | null): boolean {
  return !!results && (results.channels || []).length + (results.programs || []).length
    + (results.titles || []).length > 0;
}

function setNote(key: MessageKey | '', isError = false): void {
  searchNote.hidden = !key;
  searchNote.textContent = key ? tr(key) : '';
  searchNote.classList.toggle('err', isError);
}

function turnNote(key: MessageKey, isError = false): HTMLElement {
  return el('p', `search-note${isError ? ' err' : ''}`, tr(key));
}

// A reply that says what can't be done, as a note rather than a card.
const DONE_NOTE: { [kind: string]: MessageKey } = {
  unsupported: 'aiUnsupported', record: 'recordUnavailable', unseekable: 'cannotSeek',
  'at-start': 'seekAtStart', 'at-end': 'seekAtEnd', 'watchlist-full': 'watchlistFull', pick: 'nameOneExactly',
  'no-replay': 'catchupUnavailable',
};

// A seek's length in hours, minutes, and seconds, the parts it has.
function seekLength(seconds: number): string {
  const total = Math.abs(Math.round(seconds));
  const parts: string[] = [];
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours) parts.push(tr('durationHours', { count: hours }));
  if (minutes) parts.push(tr('durationMinutes', { count: minutes }));
  if (rest || !parts.length) parts.push(tr('durationSeconds', { count: rest }));
  return parts.join(' ');
}

function seekLabel(done: NonNullable<CompanionReply['done']>): string {
  if (done.seek === 'start') return tr('startOver');
  if (done.seek === 'live') return tr('goLive');
  const seconds = done.seconds || 0;
  return tr(seconds < 0 ? 'seekBack' : 'seekForward', { time: seekLength(seconds) });
}

function doneHeading(done: NonNullable<CompanionReply['done']>): MessageKey {
  if (DONE_NOTE[done.kind]) return DONE_NOTE[done.kind];
  return done.kind === 'reminder' ? 'reminderSet' : done.kind === 'info' ? 'nowPlaying' : 'aiDone';
}

// What an info reply says of what plays where it names nothing, as the TV told it.
const PLAYING_LABEL: Record<NonNullable<NonNullable<CompanionReply['done']>['playing']>, MessageKey> = {
  none: 'nothingPlaying', live: 'kindLive', catchup: 'kindCatchup', movie: 'movieLabel', episode: 'seriesLabel',
};

function doneCard(turn: Turn, done: NonNullable<CompanionReply['done']>): HTMLElement {
  const card = el('div', `ai-reply${turn.undone ? ' undone' : ''}`);
  const head = el('div', 'ai-reply-head');
  head.appendChild(el('span', 'ai-reply-title', `✦ ${tr(doneHeading(done))}`));
  const undoCommand = done.undo;
  if (undoCommand && !turn.undone) {
    const undo = el('button', 'result-action', tr('undo'));
    undo.type = 'button';
    undo.addEventListener('click', () => {
      if (undo.disabled) return;
      tap();
      undo.disabled = true;
      act(undoCommand).then((data) => {
        undo.disabled = false;
        if (!data || !data.ok) {
          // What it undid is gone: the button would fail the same way again.
          if (data && (data.error === 'ended' || data.error === 'idle' || data.error === 'missing') && turn.done) {
            delete turn.done.undo;
            renderTurn(turn);
          }
          return;
        }
        // A watchlist with no room took nothing back.
        if (data.full) {
          flash('watchlistFull');
          return;
        }
        turn.undone = true;
        renderTurn(turn);
      }).catch(() => { undo.disabled = false; });
    });
    head.appendChild(undo);
  }
  card.appendChild(head);
  const parts = done.kind === 'audio' ? [tr('audioTrack'), done.title]
    : done.kind === 'subtitles' ? [tr('subtitles'), done.title]
      : done.kind === 'subtitles-off' ? [tr('subtitles'), tr('subtitlesOff')]
        : done.kind === 'section' ? [tr(done.section === 'settings' ? 'navSettings' : 'navGuide')]
          : done.kind === 'favorite' ? [tr(done.already ? (done.on ? 'favoriteAlreadyAdded' : 'favoriteNotAdded')
            : done.on ? 'favoriteAdded' : 'favoriteRemoved', { name: done.title })]
            : done.kind === 'episode' ? [tr(done.step === 'previous' ? 'previousEpisode' : 'nextEpisode'), done.title, done.detail]
              : done.kind === 'seek' ? [seekLabel(done), done.title]
                : done.kind === 'replay' ? [tr('catchupPlaying'), done.title, done.detail]
                : done.kind === 'watchlist' ? (done.already
                  ? [tr(done.on ? 'watchlistAlreadyAdded' : 'watchlistNotAdded', { name: done.title })]
                  : [tr(done.on ? 'watchlistAdded' : 'watchlistRemoved'), done.title])
              : [done.title, done.detail];
  let detail = parts.filter(Boolean).join(' · ');
  if (done.kind === 'info') {
    const times: string[] = [];
    if (done.start && done.stop) {
      times.push(rangeLabel(done.start, done.stop));
      const left = Math.ceil((done.stop - Date.now()) / 60000);
      if (done.playing === 'live' && done.start <= Date.now() && left > 0) times.push(tr('timeLeft', { minutes: left }));
    }
    // Nothing named: nothing plays, or a guarded channel or title does.
    if (!detail) detail = tr(PLAYING_LABEL[done.playing || 'none']);
    detail = times.concat(detail).join(' · ');
  } else if (done.kind === 'volume') {
    const volume = turn.volume;
    detail = volume && volume.muted ? tr('mute')
      : volume && typeof volume.volume === 'number' ? tr('volumeLevel', { level: volume.volume }) : '';
  } else if (done.start) detail = `${timeLabel(done.start)} · ${detail}`;
  if (detail) card.appendChild(el('div', 'ai-reply-detail', detail));
  return card;
}

// Draws one turn into its own node, so the others keep their state.
function renderTurn(turn: Turn): void {
  const node = turn.node || el('div', 'ai-turn');
  turn.node = node;
  clear(node);
  const question = el('div', 'ai-question');
  question.appendChild(el('div', 'ai-bubble', turn.query));
  node.appendChild(question);
  if (turn.phase === 'loading') {
    node.appendChild(turnNote('aiLoading'));
    return;
  }
  if (turn.phase === 'failed') {
    node.appendChild(turnNote(turn.unreached ? 'tvNoReply' : turn.refused ? turn.refused : turn.limit ? 'aiLimit' : 'aiFailed', true));
    if (turn.fallback && hasResults(turn.fallback)) appendResults(node, turn.fallback, null);
    return;
  }
  // A request the AI read but no action does, or a recording: said plainly, with no card.
  if (turn.done && DONE_NOTE[turn.done.kind]) node.appendChild(turnNote(DONE_NOTE[turn.done.kind]));
  else if (turn.done) node.appendChild(doneCard(turn, turn.done));
  if (turn.results && hasResults(turn.results)) appendResults(node, turn.results, turn.reasons || {});
  else if (!turn.done) node.appendChild(turnNote('noResults'));
}

function turnSummary(turn: Turn): string {
  if (turn.phase === 'failed') return tr(turn.unreached ? 'tvNoReply' : turn.refused ? turn.refused : turn.limit ? 'aiLimit' : 'aiFailed');
  if (turn.done) return tr(doneHeading(turn.done));
  const results = turn.results;
  if (!results || !hasResults(results)) return tr('noResults');
  const sections: MessageKey[] = [];
  if ((results.channels || []).length) sections.push('resultsChannels');
  if ((results.programs || []).length) sections.push('resultsPrograms');
  if ((results.titles || []).length) sections.push('resultsTitles');
  return sections.map(key => tr(key)).join(', ');
}

function renderThread(): void {
  // Turns dropped past the limit leave; the rest keep their nodes.
  const keep = turns.map(turn => turn.node);
  Array.from(aiThread.children).forEach((child) => {
    if (keep.indexOf(child as HTMLElement) < 0) aiThread.removeChild(child);
  });
  for (const turn of turns) {
    if (!turn.node) renderTurn(turn);
    if (turn.node!.parentNode !== aiThread) aiThread.appendChild(turn.node!);
  }
}

function renderSearch(): void {
  const ai = !!(tvState && tvState.ai);
  searchInput.placeholder = tr(ai ? 'askPlaceholder' : 'searchPlaceholder');
  searchInput.setAttribute('aria-label', tr('tabSearch'));
  searchForm.classList.toggle('ask', ai);
  searchInput.setAttribute('enterkeyhint', ai ? 'send' : 'search');
  const submit = searchForm.querySelector<HTMLButtonElement>('.search-submit')!;
  submit.setAttribute('aria-label', tr(ai ? 'send' : 'tabSearch'));
  submit.setAttribute('title', tr(ai ? 'send' : 'tabSearch'));
  const query = searchInput.value.trim();
  // Where AI search isn't on, the empty tab says what it takes.
  const configured = !tvState || ai || query ? null : aiConfigured();
  aiSetupHint.hidden = configured !== false;
  aiTurnOnHint.hidden = configured !== true;
  renderStart(query);
  renderThread();
  clear(searchResults);
  if (searchState.phase === 'loading') setNote('searching');
  else if (query && searchState.phase === 'shown' && !hasResults(searchState.results)) {
    // The words found nothing, but the AI may still make sense of them.
    setNote(ai ? 'noMatchesAsk' : 'noResults');
  }
  else setNote('');
  if (query && searchState.phase === 'shown' && searchState.results) {
    appendResults(searchResults, searchState.results, null);
  }
}

let startKey = '';

// The tab opens on example requests and the TV's recent and favorite
// channels; the conversation adds on below them, so they stay a scroll up.
// Words typed before any request take the place for their results.
function renderStart(query: string): void {
  searchStart.hidden = !tvState || (!!query && !turns.length);
  // Rebuilt only when its rows change: above the conversation, a rebuild
  // would shift the page and drop a tap or a screen reader's place. What
  // airs on a channel changes in place.
  const rows = tvState ? (tvState.recent || []).concat(tvState.favorites || []) : [];
  const key = tvState ? JSON.stringify([locale(), tvState.ai, tvState.catalog, (tvState.recent || []).length,
    rows.map(row => [row.key, row.cid, row.index, row.name, !!row.detail])]) : '';
  if (key === startKey) {
    searchStart.querySelectorAll('.result-row').forEach((node, index) => {
      const detail = node.querySelector('.result-detail');
      if (detail && rows[index]) detail.textContent = rows[index].detail;
    });
    return;
  }
  startKey = key;
  clear(searchStart);
  if (!tvState) return;
  if (tvState.ai) searchStart.appendChild(askExamples(tvState.catalog));
  if ((tvState.recent || []).length) {
    searchStart.appendChild(resultSection(tr('recentChannels'), channelRows(tvState.recent)));
  }
  if ((tvState.favorites || []).length) {
    searchStart.appendChild(resultSection(tr('favoriteChannels'), channelRows(tvState.favorites)));
  }
}

// The TV drops a search for a newer one, so the page's own searches, live
// and fallback, take turns; one no longer wanted by its turn isn't sent.
let searchQueue: Promise<unknown> = Promise.resolve();
function keywordSearch(query: string, wanted: () => boolean): Promise<CompanionReply | null> {
  const run = searchQueue.then(() => (wanted() ? companionCommand({ type: 'search', query }) : null));
  searchQueue = run.catch(ignore);
  return run;
}

function runSearch(query: string): void {
  const seq = ++searchSeq;
  if (!query) {
    searchState = { phase: 'idle', results: null };
    renderSearch();
    return;
  }
  searchState = { phase: 'loading', results: searchState.results };
  renderSearch();
  keywordSearch(query, () => seq === searchSeq).then((data) => {
    if (seq !== searchSeq) return;
    if (!data || !data.ok) {
      if (data && data.error === 'superseded') return;
      throw new Error('search');
    }
    searchState = { phase: 'shown', results: data.results ?? null };
    renderSearch();
    // Below a conversation, the results would land out of view.
    if (turns.length) {
      const shown = searchResults.firstChild ? searchResults : searchNote;
      if (shown.scrollIntoView) shown.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }).catch(() => {
    if (seq !== searchSeq) return;
    searchState = { phase: 'shown', results: null };
    renderSearch();
    setNote('tvNoReply', true);
  });
}

// A request joins the conversation at once and the box clears for the next
// one; requests go to the TV one at a time, since a new one cancels the last.
function runAsk(query: string): void {
  const turn: Turn = {
    query, phase: 'loading', limit: false, done: null, results: null, reasons: null,
    fallback: null, undone: false, unreached: false, sent: false, askedAt: Date.now(), node: null,
  };
  turns.push(turn);
  if (turns.length > MAX_TURNS) turns = turns.slice(turns.length - MAX_TURNS);
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = null;
  searchSeq++;
  searchInput.value = '';
  searchState = { phase: 'idle', results: null };
  renderSearch();
  if (turn.node && turn.node.scrollIntoView) turn.node.scrollIntoView({ block: 'start', behavior: 'smooth' });
  const settle = (): void => {
    renderTurn(turn);
    renderSearch();
    announce(turnSummary(turn));
    // Don't pull the page away from what the user turned to since asking.
    const busy = !!searchInput.value.trim() || scrolledAt > turn.askedAt;
    if (!busy && turn === turns[turns.length - 1] && turn.node && turn.node.scrollIntoView) {
      turn.node.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  };
  askQueue = askQueue.then<CompanionReply | null | typeof SKIPPED | typeof UNREACHED>(() => {
    // A request that left the conversation, or already failed, is never sent.
    if (turns.indexOf(turn) < 0 || turn.phase !== 'loading') return SKIPPED;
    if (tokenRejected) return UNREACHED;
    const ask = (): Promise<CompanionReply | null> | typeof SKIPPED => {
      // The TV may have been given up on while it was being checked.
      if (turn.phase !== 'loading') return SKIPPED;
      turn.sent = true;
      // With the TV's AI turned off since, a request is a plain search.
      const plain = (): Promise<CompanionReply | null> => keywordSearch(query, () => true);
      if (tvState && !tvState.ai) return plain();
      return companionCommand({ type: 'ask', text: query, locale: locale() }, ASK_WAIT_MS)
        .then(reply => (reply && reply.error === 'ai-off' ? plain() : reply));
    };
    if (connection !== 'disconnected') return ask();
    // After a lost connection, check quickly that the TV is back first.
    // Any answer from the service, even busy, means the request can go.
    return companionCommand({ type: 'hello' }, PROBE_WAIT_MS).then<CompanionReply | null | typeof SKIPPED | typeof UNREACHED, CompanionReply | null | typeof SKIPPED | typeof UNREACHED>(ask, (error: Error) => (
      turn.phase !== 'loading' ? SKIPPED : error.message === UNREACHABLE || tokenRejected ? UNREACHED : ask()));
  }).then((data) => {
    if (data === SKIPPED) return;
    if (data === UNREACHED) {
      turn.phase = 'failed';
      turn.unreached = true;
      settle();
      return;
    }
    if (!data || !data.ok) {
      turn.phase = 'failed';
      turn.limit = !!data && data.error === 'limit';
      turn.refused = data && data.error === 'busy' ? 'tvBusy' : data && data.error === 'unavailable' ? 'tvNoReply' : null;
    } else {
      turn.phase = 'shown';
      turn.done = data.done ?? null;
      turn.volume = data.volume ?? null;
      turn.results = data.results ?? null;
      turn.reasons = data.reasons ?? null;
      // Only the latest change can be undone: an older track number may
      // no longer mean the same track.
      if (turn.done) dropStaleUndo(turn, turn.done);
    }
    settle();
    // A TV that refused was understood: a plain search would answer nothing asked.
    if (turn.phase === 'failed' && !turn.refused) runKeywordFallback(turn);
  }).catch(() => {
    if (turn.phase !== 'loading') return;
    turn.phase = 'failed';
    turn.unreached = connection === 'disconnected';
    settle();
    if (!turn.unreached) runKeywordFallback(turn);
  });
}

// A track number means a track of what's playing, so a change of channel,
// title, section, or track leaves the older track undos meaning something
// else. A newer favorite change of a channel leaves its older undos
// restoring the wrong state. A reminder's undo names its program and stays good.
function dropStaleUndo(turn: Turn, done: NonNullable<CompanionReply['done']>): void {
  const kind = done.kind;
  const playing = kind === 'tune' || kind === 'title' || kind === 'episode' || kind === 'section'
    // Back to live from a catch-up tunes the channel anew.
    || (kind === 'seek' && done.seek === 'live' && done.playing === 'live');
  const favorite = kind === 'favorite' && done.undo && done.undo.type === 'favorite' ? done.undo.key : null;
  const listed = kind === 'watchlist' && done.undo && done.undo.type === 'watchlist'
    ? `${done.undo.kind}:${done.undo.id}` : null;
  const stale = (undo: NonNullable<CompanionReply['done']>['undo'] & object): boolean =>
    (undo.type === 'audio-track' && (playing || kind === 'audio'))
    || (undo.type === 'subtitle-track' && (playing || kind === 'subtitles' || kind === 'subtitles-off'))
    || (undo.type === 'favorite' && undo.key === favorite)
    || (undo.type === 'watchlist' && `${undo.kind}:${undo.id}` === listed)
    // A seek undo returns to where the latest seek started; older ones to points since left.
    || (undo.type === 'seek' && (playing || (kind === 'seek' && !!done.undo)));
  turns.forEach((other) => {
    if (other === turn || !other.done || !other.done.undo || !stale(other.done.undo)) return;
    delete other.done.undo;
    if (other.node) renderTurn(other);
  });
}

// Cleared first, so a screen reader also reads an outcome repeated word for word.
function announce(text: string): void {
  aiStatus.textContent = '';
  // Outcomes that land together read as the latest one.
  if (announceTimer) clearTimeout(announceTimer);
  announceTimer = setTimeout(() => {
    announceTimer = null;
    aiStatus.textContent = text;
  }, 100);
}

let announceTimer: ReturnType<typeof setTimeout> | null = null;

let scrolledAt = 0;
window.addEventListener('touchmove', () => { scrolledAt = Date.now(); }, { passive: true });
window.addEventListener('wheel', () => { scrolledAt = Date.now(); }, { passive: true });

const SKIPPED = Symbol('skipped');
const UNREACHED = Symbol('unreached');
let askQueue: Promise<unknown> = Promise.resolve();

function runKeywordFallback(turn: Turn): void {
  keywordSearch(turn.query, () => turns.indexOf(turn) >= 0).then((data) => {
    if (!data || !data.ok) return;
    turn.fallback = data.results ?? null;
    renderTurn(turn);
  }).catch(() => { /* the turn already says it failed */ });
}

searchInput.addEventListener('input', () => {
  if (searchTimer) clearTimeout(searchTimer);
  const query = searchInput.value.trim();
  renderSearch();
  searchTimer = setTimeout(() => {
    searchTimer = null;
    runSearch(query);
  }, SEARCH_DELAY_MS);
});

// With AI on, the keyboard's search key asks it; else it searches at once.
searchForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const query = searchInput.value.trim();
  // The keyboard stays up for the next request in the conversation.
  if (query && tvState && tvState.ai) {
    runAsk(query);
    return;
  }
  searchInput.blur();
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = null;
  runSearch(query);
});

aiSetupHint.addEventListener('click', () => {
  if (finishSettle) finishSettle();
  tap();
  saveTab('setup');
  selectTab('setup');
  // A folded group has no box to scroll to.
  const group = document.querySelector('.config-fields[data-action="ai"]')!.closest('details')!;
  group.open = true;
  group.scrollIntoView({ block: 'start' });
});

function renderCompanion(): void {
  // New tab text, as after a language change, moves the tabs under it.
  placeIndicator(currentTab);
  renderConnection();
  renderRemote();
  renderVolume();
  turns.forEach((turn) => { if (turn.node) renderTurn(turn); });
  if (currentTab === 'search') renderSearch();
}

// Shows the tabs, on the one used last, once the page is paired, and
// returns that tab.
export function show(onSetupTab: () => void, hasAiServer: () => boolean | null): Tab {
  refreshSetup = onSetupTab;
  aiConfigured = hasAiServer;
  tokenRejected = false;
  appTabs.hidden = false;
  // The highlight starts on its tab rather than sliding in from the left.
  tabList.classList.add('dragging');
  selectTab(currentTab);
  void tabIndicator.offsetWidth;
  tabList.classList.remove('dragging');
  return currentTab;
}

// Hides the tabs until the page pairs again.
export function hide(): void {
  appTabs.hidden = true;
  remoteCard.hidden = true;
  searchCard.hidden = true;
  setupCard.hidden = true;
  closeTracks();
}

// Redraws the Remote and Search tabs' text, as after a language change.
export const render = renderCompanion;
