import type { Action, CatchupInfo, Channel, PlaylistEntry, Programme, VodItem, SeriesItem } from '../types';
import { SpatialNav, isFocusMove } from '../navigation/spatial-nav';
import { Focus, type FocusScope } from '../navigation/focus-scope';
import { InputMode } from '../navigation/input-mode';
import { fontScale, html, inShownView, raw, type Safe } from '../utils/dom';
import { liveSource, ProgramTranslation, programTitle, programView } from './program-translation';
import { channelLockBadge, seriesLockBadge, vodLockBadge } from './parental-badge';
import { PosterTiles } from './poster-tiles';
import { morph } from '../utils/morph';
import { PlaylistService } from '../services/playlist-service';
import { EpgService } from '../services/epg-service';
import { ReminderService } from '../services/reminder-service';
import { StorageService } from '../services/storage-service';
import { catchupProgramme, findCatchupProgress } from '../utils/catchup-progress';
import { XtreamArchiveService } from '../services/xtream-archive';
import { catchupNeedsId, hasCatchup } from '../utils/catchup-url';
import { SearchQueryExpansion } from './search-query-expansion';
import { expansionQuery } from '../services/search-expansion';
import { channelExactStreamKey, channelKey } from '../utils/channel';
import { formatDayLabel, formatTime } from '../utils/time';
import { showToast } from './toast';
import { CatchupResumePrompt } from './catchup-resume-prompt';
import { CONFIG } from '../config';
import { createLogger } from '../utils/logger';
import { t } from '../i18n';
import { VirtualList } from '../utils/virtual-list';
import { VirtualScrollGuard, type VirtualScrollAxis } from '../utils/virtual-scroll';
import {
  catalogParentalRequest,
  liveParentalRequest,
  ParentalControlService,
} from '../services/parental-control';
import type { SearchQueryResponse } from '../workers/tasks';
import { LlmService } from '../services/llm/llm-service';
import { LlmError } from '../services/llm/client';
import {
  askSearch,
  SEARCH_ASK_FEATURE,
  type AskFilter,
  type AskType,
} from '../services/ask-search/ask-query';
import { askPlan, askWeekday, askWindows } from '../services/ask-search/time-window';
import {
  askCatalogCategories,
  unlockedCategories,
  type AskCatalogCategories,
} from '../services/ask-search/catalog-source';
import { AI_ICON } from './icons';
import { genreLabel, programGenre } from '../services/program-genres';
import {
  SearchSession,
  type ProgramResult,
  type ResultLists,
} from '../services/search/search-engine';

const log = createLogger('Search');
const SEARCH_LIST_VIEWPORT = 420;
const SEARCH_RAIL_VIEWPORT = 1760;
const SEARCH_ROW_OVERSCAN = 6;
// A program row's height, as `.search-program-row` sets it in css/search.css,
// plus the 8px gap to the next row: the part that grows with the text size,
// and the part that doesn't.
const SEARCH_PROGRAM_ROW_TEXT = 69;
const SEARCH_PROGRAM_ROW_FIXED = 40;

// The guide's category, else the AI model's genre behind the AI mark.
function programGenreText(programme: Programme): Safe | string {
  if (programme.category) return html` · ${programme.category}`;
  const genre = programGenre(programme);
  return genre ? html` · <span class="ai-icon">${raw(AI_ICON)}</span>${genreLabel(genre)}` : '';
}

function programRowStride(scale: number): number {
  return SEARCH_PROGRAM_ROW_FIXED + SEARCH_PROGRAM_ROW_TEXT * scale;
}
const SEARCH_RAIL_OVERSCAN = 4;

export interface SearchHandlers {
  onRevealTabBar: () => void;
  // A result arrived after the remote waited in the box: let it go.
  onReleaseTabBar: () => void;
  onBack: () => void;
  onPlayChannel: (index: number, catchup?: CatchupInfo) => void;
  onOpenMovie: (account: PlaylistEntry, vod: VodItem) => void;
  onOpenSeries: (account: PlaylistEntry, series: SeriesItem) => void;
}

// The result the remote was on, by what it shows rather than where it sat:
// a channel's or programme's place in the list can change while Search is away.
interface FocusTarget {
  key: string;
  // The result's data-focus-id: null when it had none, as for the AI action.
  id: string | null;
}

// Ask mode: an AI search for the query, its filter shown above its results.
type AskView =
  | { phase: 'idle' }
  | { phase: 'loading'; query: string }
  | { phase: 'shown'; query: string; filter: AskFilter; catalog: AskCatalogCategories | null }
  | { phase: 'failed'; query: string; reason: string };

// The Search section: one query box over Channels / Programs / Movies / Series.
// Results are relevance-ranked and capped; movies and series match the account's
// full catalogs, loaded once on open and cached. A SearchSession holds the
// index and answers the queries; this view shows them and owns the focus.
// Up from the box reveals the tab bar; Back returns to Live. The global key
// handler ignores INPUT keydowns, so the box owns its own text input + focus-out
// keys.
export class Search {
  private nav: SpatialNav;
  readonly focusScope: FocusScope;
  private readonly engine: SearchSession;
  private query = '';
  // The query whose catalog results are shown; only the worker ranks a record.
  private catalogQuery: string | null = null;
  // The query the results shown answer.
  private resultsQuery: string | null = null;
  private visibleChannels: Channel[] = [];
  private visiblePrograms: ProgramResult[] = [];
  private visibleMovies: VodItem[] = [];
  private visibleSeries: SeriesItem[] = [];
  private resumePrompt = new CatchupResumePrompt('prompt.search');
  private programVirtualizer = this.createVirtualizer(programRowStride(1), SEARCH_ROW_OVERSCAN, SEARCH_LIST_VIEWPORT);
  private programStride = programRowStride(1);
  // The text size the program rows were last sized for.
  private programTextSize: string | null = null;
  private readonly channelRailVirtualizer = this.createVirtualizer(240, SEARCH_RAIL_OVERSCAN, SEARCH_RAIL_VIEWPORT);
  private readonly movieVirtualizer = this.createVirtualizer(240, SEARCH_RAIL_OVERSCAN, SEARCH_RAIL_VIEWPORT);
  private readonly seriesVirtualizer = this.createVirtualizer(240, SEARCH_RAIL_OVERSCAN, SEARCH_RAIL_VIEWPORT);
  private scrollFrame: number | null = null;
  // The window each virtual rail last rendered; its cells sit at fixed
  // offsets, so a scroll inside the window needs no render.
  private readonly railWindows = new Map<string, string>();
  private queryFrame: number | null = null;
  private queryGeneration = 0;
  private queryPending = false;
  private readonly expansion = new SearchQueryExpansion(
    (key: string) => this.applyExpansion(key),
    (key: string) => this.moreWhenSettled === key,
  );
  // The other queries that added the results shown.
  private expandedTerms: string[] = [];
  // The normalized query whose settled ranking the worker said would try more.
  private moreWhenSettled: string | null = null;
  // The query generation an expansion reranks: its sections keep their order
  // and its render keeps the focused result in place.
  private expansionGeneration = -1;
  private sectionOrder: string[] = [];
  // Down/Enter handed focus over before the results existed; focus them once a query renders.
  private focusPending = false;
  private focusWaitingInBox = false;
  // Resumed over the results it kept: they and their focus stand until the
  // rebuilt index reruns the query.
  private keptForResume = false;
  // A pending focus that waits without handing the keys to the search box,
  // for the result the remote was on when Search was left, if it comes back.
  private focusQuietly = false;
  private quietFocus: FocusTarget | null = null;
  private quietTimer: number | null = null;
  // The result the remote was on when Search was left.
  private leftFocus: FocusTarget | null = null;
  private readonly scrollGuard = new VirtualScrollGuard();
  private ask: AskView = { phase: 'idle' };
  // Bumped by each AI search and each way out of one, so a late reply is dropped.
  private askSeq = 0;
  private askController: AbortController | null = null;
  // The query the AI last searched, whose action stays offered.
  private askUsedFor: string | null = null;
  private readonly posters: PosterTiles;

  constructor(private container: HTMLElement, private handlers: SearchHandlers) {
    this.posters = new PosterTiles(container);
    ProgramTranslation.subscribe(() => {
      if (this.active && inShownView(this.container)) this.render();
    });
    this.focusScope = Focus.register({
      id: 'view.search',
      root: container,
      leaveFor: { up: 'tabbar' },
      defaultKey: () => this.navKey(),
      resolve: (key) => this.resolveKey(key),
      // The keys went elsewhere: a result waited for no longer comes.
      onRelease: () => this.viewerMoved(),
    });
    this.nav = new SpatialNav(container, undefined, { scope: this.focusScope });
    // Activate the result under the pointer by coordinate hit-test, so it lands
    // here regardless of D-pad focus; the container is marked `data-self-activate`
    // so the global click handler skips this subtree and doesn't double-fire.
    this.container.setAttribute('data-self-activate', '');
    this.container.addEventListener('click', (e: MouseEvent) => this.onPointerRelease(e.clientX, e.clientY));
    this.container.addEventListener('scroll', (e: Event) => this.onVirtualScroll(e), true);
    this.container.addEventListener('nav:hover', () => this.viewerMoved());
    // The wheel scrolls the results pane itself, which no virtual list sees.
    this.container.addEventListener('nav:wheel', () => this.viewerMoved());
    this.engine = new SearchSession({
      expansion: this.expansion,
      indexChanged: (wasPartial, settled) => {
        if (this.keptForResume) {
          if (!settled) return;
          this.keptForResume = false;
          if (this.query.trim()) {
            void this.startQuery(++this.queryGeneration, true);
            return;
          }
        }
        if (this.query.trim()) this.requery(wasPartial);
        else if (settled) this.render();
      },
      catalogSettled: () => this.applyPendingFocus(),
      catalogRefreshed: () => {
        // Keep current results and focus on screen when they already belong to this query.
        const keep = !this.queryPending && this.queryFrame === null;
        return this.query.trim() ? this.startQuery(++this.queryGeneration, keep) : Promise.resolve();
      },
      // The same query reruns: its results, and the focus on them, stay up until
      // the new ones replace them, so a guide landing never blanks the focused row.
      programmesRefreshed: () => (
        this.query.trim() ? this.startQuery(++this.queryGeneration, true) : Promise.resolve()
      ),
      // The results on screen, their focus, and how many are shown stay until
      // the query reruns on the new list.
      channelsRefreshed: (reindexed) => {
        if (reindexed && this.query.trim()) this.requery(true);
        else this.render();
      },
      reopen: () => this.reopen(),
      released: () => this.clearResults(),
    }, 'search');
  }

  get active(): boolean {
    return this.engine.active;
  }

  get hasQuery(): boolean {
    return !!this.query.trim();
  }

  private get account(): PlaylistEntry | null {
    return this.engine.account;
  }

  private onPointerRelease(x: number, y: number): void {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-focusable]');
    if (!el || !this.container.contains(el)) return;
    if (this.focusQuietly) this.cancelPendingFocus();
    this.nav.focus(el, 'pointer');
    this.onSelect();
  }

  private navKey(): string | null {
    const el = this.nav.focused;
    return el && this.container.contains(el) ? el.dataset.key ?? null : null;
  }

  // A channel can show as both a tile and a row: the ring goes on the one
  // the nav holds.
  private resolveKey(key: string): HTMLElement | null {
    const el = this.nav.focused;
    if (el && this.container.contains(el) && el.dataset.key === key) return el;
    return Array.from(this.container.querySelectorAll<HTMLElement>('[data-focusable][data-key]'))
      .find((item) => item.dataset.key === key) ?? null;
  }

  open(account: PlaylistEntry | null, query = ''): Promise<void> {
    // Not async, so the index build's promise is returned as is; a throw
    // still rejects it, as callers expect.
    try {
      // Reopened over the same search, as after a PIN or a list change: shown AI
      // results stay and run again on the new lists; only a running one stops.
      const ask = this.ask;
      const keep = ask.phase === 'shown' && account?.id === this.account?.id && ask.query === query.trim();
      const reuseWorkerIndex = this.engine.prepare(account);
      this.cancelScheduledQuery();
      if (!keep) this.cancelAsk();
      // A focus handoff waiting for the last query's results is not for this one.
      if (query.trim() !== this.query.trim()) this.cancelPendingFocus();
      this.query = query;
      if (!reuseWorkerIndex) this.clearResults();
      this.render();
      if (reuseWorkerIndex) {
        this.engine.reuse();
        return Promise.resolve();
      }
      return this.engine.start(query);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  // Shown again after leaving for something it does not return from, such as
  // playback: the session opens again over the query and results it kept.
  resume(account: PlaylistEntry | null): Promise<void> {
    let mode = 'kept';
    const query = this.query;
    let session = this.engine.session;
    // Results the session could not reopen over must not stand for it.
    const failed = (error: unknown): void => {
      log.error('Search resume failed', 'event=search.resume.failed', `mode=${mode}`, error);
      // A newer open or query took over since: the failure is not its own.
      if (this.engine.session !== session || this.query !== query) return;
      this.cancelPendingFocus();
      this.keptForResume = false;
      // Nothing this attempt began stays pending or holds the worker; the next
      // showing of Search tries again.
      this.engine.abandon();
      this.clearResults();
      try {
        this.render();
      } catch {
        // The failure above is already reported; nothing more is shown.
      }
    };
    try {
      // The query's expansion picks up where leaving stopped it.
      this.expansion.plan(this.query);
      // Results kept for another query than the one now in the box, as one
      // typed but not run before leaving, are no answer to show for it.
      const shown = this.resultsQuery === this.query.trim()
        && (this.visibleChannels.length > 0 || this.visiblePrograms.length > 0
          || this.visibleMovies.length > 0 || this.visibleSeries.length > 0);
      // Results cleared or out of date while away: search again from the start.
      if (!this.query.trim() || !shown || !this.engine.canResumeOver(account)) {
        mode = 'fresh';
        const target = this.leftFocus;
        this.queryPending = !!this.query.trim();
        const opened = this.open(account, this.query);
        session = this.engine.session;
        // A reused index settles nothing that would run the query.
        if (this.query.trim() && !this.engine.pendingIndex) void this.startQuery(++this.queryGeneration);
        if (target) {
          // The remote was on a result: it, or else the first new one, takes the focus.
          this.focusPending = true;
          this.focusWaitingInBox = false;
          this.focusQuietly = true;
          this.quietFocus = target;
          this.quietTimer = window.setTimeout(() => {
            this.quietTimer = null;
            if (this.focusQuietly) this.quietWaitExpired();
          }, CONFIG.SEARCH.RESUME_FOCUS_WAIT_MS);
        }
        return opened.catch(failed);
      }
      const reuse = this.engine.prepare(account);
      this.keptForResume = !reuse;
      // Locks and translations may have changed while away.
      this.render();
      if (!reuse) {
        const started = this.engine.start(this.query);
        session = this.engine.session;
        return started.catch(failed);
      }
      this.engine.reuse();
      // The results kept may answer an older query, or one a lock changed
      // since: the query runs again over them, keeping their place and focus.
      void this.startQuery(++this.queryGeneration, true);
      return Promise.resolve();
    } catch (error) {
      failed(error);
      return Promise.resolve();
    }
  }

  // Opens on an account the viewer switched to, over the query the box holds:
  // it runs once the new index is in, or at once on an index reused.
  reopenOn(account: PlaylistEntry | null, query: string): Promise<void> {
    this.expansion.plan(query);
    const opened = this.open(account, query);
    if (query.trim() && this.active && !this.engine.pendingIndex) void this.startQuery(++this.queryGeneration);
    return opened;
  }

  // Typing reached a Search whose session ended, as a failed resume leaves
  // it: the session opens again, and the query runs once its index is in.
  private reopenForTyping(query: string): void {
    if (this.active || !query.trim()) return;
    this.open(this.account, query).catch((err: unknown) => log.error(
      'Search open failed',
      'event=xtream.view.open.failed',
      'operation=search_typing',
      err,
    ));
  }

  // The index starts over on the same account and query, which stays pending.
  private reopen(): Promise<void> {
    this.queryPending = !!this.query.trim();
    return this.open(this.account, this.query);
  }

  /** The tab bar's search box drives the query; re-render the results for it. */
  async setQuery(query: string): Promise<void> {
    this.reopenForTyping(query);
    this.focusPending = false;
    this.keptForResume = false;
    this.cancelScheduledQuery();
    this.leaveAskFor(query);
    this.query = query;
    this.expansion.plan(query);
    if (!query.trim()) {
      this.clearResults();
      this.render();
      return;
    }
    await this.startQuery(this.queryGeneration);
  }

  scheduleQuery(query: string): void {
    this.reopenForTyping(query);
    this.focusPending = false;
    this.keptForResume = false;
    this.leaveAskFor(query);
    this.query = query;
    this.expansion.plan(query);
    const generation = ++this.queryGeneration;
    if (this.queryFrame !== null) cancelAnimationFrame(this.queryFrame);
    if (!query.trim()) {
      this.queryFrame = null;
      this.clearResults();
      this.render();
      return;
    }
    this.queryFrame = requestAnimationFrame(() => {
      this.queryFrame = null;
      if (generation !== this.queryGeneration) return;
      void this.startQuery(generation);
    });
  }

  refreshPrograms(): Promise<void> {
    return this.engine.refreshPrograms();
  }

  beginChannelLoad(): void {
    this.engine.beginChannelLoad();
  }

  refreshChannels(): Promise<void> {
    return this.engine.refreshChannels();
  }

  refreshLocks(): void {
    if (!this.container.querySelector('.search-view')) return;
    // A rule change can lock a name the shown AI filter picked: run it again.
    if (this.active && this.askShownFor(this.query)) {
      void this.startQuery(++this.queryGeneration);
      return;
    }
    this.render();
  }

  // Locked content was hidden or revealed: drop the rendered results at once,
  // since their indexes point into the old channel list, then search again.
  async refreshConcealment(): Promise<void> {
    this.invalidateCatalog();
    if (!this.active) return;
    await this.reopen();
  }

  invalidateCatalog(): void {
    this.engine.invalidateCatalog();
    this.nav.resetRecovery();
    this.clearResults();
  }

  dismissPrompt(): void {
    this.resumePrompt.hide();
  }

  /** Search shows again: rows rendered while translation was off elsewhere translate now. */
  syncTranslation(): void {
    if (this.active && ProgramTranslation.active && inShownView(this.container)) this.render();
  }

  /** Search no longer shows: what its rows showed is not sent. */
  releaseTranslation(): void {
    ProgramTranslation.release(this);
  }

  deactivate(): void {
    if (this.active) this.leftFocus = this.focusTarget(this.focusScope.focusKey);
    // A query typed but not yet run has no session to run on.
    if (this.queryFrame !== null) this.cancelScheduledQuery();
    this.engine.deactivate();
    this.keptForResume = false;
    this.releaseTranslation();
    this.expansion.pause();
    // Shown AI results stay for a return to them; one still running stops.
    if (this.ask.phase === 'shown') {
      this.askController?.abort();
      this.askController = null;
    } else {
      this.cancelAsk();
    }
    this.cancelPendingFocus();
    this.queryPending = false;
  }

  handleAction(action: Action): void {
    const wasPending = this.focusPending;
    this.focusPending = false;
    // Keys while a resumed Search waits for results with nothing to move to
    // keep waiting for them, rather than send the remote up to the tab bar.
    if (wasPending && this.focusQuietly && !this.firstResult() && !this.resumePrompt.visible
      && (action === 'down' || action === 'left' || action === 'right' || action === 'select')) {
      this.focusPending = true;
      return;
    }
    // Any other key is the viewer's own move: the result waited for no longer comes.
    if (wasPending && this.focusQuietly) this.cancelPendingFocus();
    if (this.resumePrompt.visible) {
      this.resumePrompt.handleAction(action);
      return;
    }
    if (isFocusMove(action) && this.nav.showConcealed()) return;
    if (this.moveVirtualFocus(action)) return;
    switch (action) {
      case 'up':
        if (!this.nav.move('up')) this.handlers.onRevealTabBar();
        return;
      case 'down':
        if (!this.nav.move('down') && !this.firstResult()
          && (this.queryPending || this.engine.pendingIndex || this.engine.catalogLoading || this.engine.channelsArriving())) {
          if (wasPending && (this.focusWaitingInBox || this.focusQuietly)) this.focusPending = true;
          else this.focusFirstResult();
        }
        return;
      case 'left':
      case 'right':
        this.nav.move(action);
        return;
      case 'select':
        this.onSelect();
        return;
      case 'back':
        if (this.ask.phase === 'loading' || this.ask.phase === 'shown') {
          this.exitAsk();
          return;
        }
        this.handlers.onBack();
        return;
      default:
        return;
    }
  }

  private requery(wasPartial: boolean): void {
    const generation = ++this.queryGeneration;
    if (!wasPartial) {
      void this.startQuery(generation);
      return;
    }
    // Keep the partial results on screen, and their focus, until the fuller set replaces them.
    this.engine.beginCompletion(generation);
    void this.startQuery(generation, true).then(() => {
      this.engine.endCompletion(generation);
      if (generation !== this.queryGeneration) return;
      this.applyPendingFocus();
    });
  }

  private onSelect(): void {
    const el = this.nav.focused;
    // A result a re-render removed opens nothing; the next arrow recovers focus.
    if (!el || !this.container.contains(el)) return;
    if (el.classList.contains('search-input')) {
      const input = el as HTMLInputElement;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      return;
    }
    if (el.dataset.searchAsk !== undefined) {
      this.onAskAction(el);
      return;
    }
    // Only a query that opened something is worth remembering, not every keystroke.
    const query = this.query;
    if (el.dataset.channelIndex !== undefined) {
      const index = parseInt(el.dataset.channelIndex, 10);
      const channel = PlaylistService.channels[index];
      if (channel) rememberQuery(query, liveParentalRequest(channel));
      this.handlers.onPlayChannel(index);
    } else if (el.dataset.programIndex !== undefined) {
      void this.activateProgram(parseInt(el.dataset.programIndex, 10), query);
    } else if (this.account && el.dataset.streamId !== undefined) {
      const v = this.visibleMovies.find((x) => x.streamId === el.dataset.streamId);
      if (!v) return;
      rememberQuery(query, catalogParentalRequest('vod', { ...v, id: v.streamId }));
      this.handlers.onOpenMovie(this.account, v);
    } else if (this.account && el.dataset.seriesId !== undefined) {
      const s = this.visibleSeries.find((x) => x.seriesId === el.dataset.seriesId);
      if (!s) return;
      rememberQuery(query, catalogParentalRequest('series', { ...s, id: s.seriesId }));
      this.handlers.onOpenSeries(this.account, s);
    }
  }

  private firstResult(): HTMLElement | null {
    // Enter from the box opens results; the AI search, which spends a
    // request, takes the focus only when there are none.
    return this.container.querySelector<HTMLElement>('.search-results [data-focusable]:not([data-search-ask])')
      ?? this.container.querySelector<HTMLElement>('.search-results [data-search-ask]');
  }

  /** Move focus into the first result (called when the tab bar's search box
   *  hands off with Enter / Down). */
  focusFirstResult(): void {
    this.focusPending = true;
    this.focusWaitingInBox = false;
    this.focusQuietly = false;
    this.quietFocus = null;
    if (this.queryFrame !== null) {
      this.cancelScheduledQuery();
      void this.startQuery(this.queryGeneration);
    }
    this.applyPendingFocus();
  }

  private waitInSearchBox(): void {
    if (!this.focusWaitingInBox) {
      this.focusWaitingInBox = true;
      this.handlers.onRevealTabBar();
    }
  }

  // Waits out superseded queries and a catalog still loading: only a render of
  // the latest query with something to focus completes the handoff.
  private applyPendingFocus(): void {
    if (!this.focusPending || !this.active) return;
    // The viewer moved on from Search while it waited quietly.
    if (this.focusQuietly && Focus.owner() !== this.focusScope) {
      this.cancelPendingFocus();
      return;
    }
    if (this.queryPending) {
      // Wait in the search box, not on a blank screen, while the query runs.
      if (!this.focusQuietly) this.waitInSearchBox();
      return;
    }
    const first = this.firstResult();
    if (!first && (this.engine.catalogLoading || this.engine.pendingIndex || this.engine.channelsArriving())) {
      // Wait in the search box, not on a blank screen, for the catalog or channels.
      if (!this.focusQuietly) this.waitInSearchBox();
      return;
    }
    const waited = this.focusWaitingInBox;
    const target = this.focusQuietly ? this.quietFocus : null;
    let kept: HTMLElement | null = null;
    if (target && first) {
      const key = this.currentKey(target);
      kept = key ? this.revealFocusedKey(key) : null;
      // Its source still indexes, or the answer with it is on its way.
      if (!kept && this.targetPending(target.key)) return;
    }
    this.cancelPendingFocus();
    // Nothing matched: keep the remote in the search box, not on a blank screen.
    if (!first) {
      if (!waited) this.handlers.onRevealTabBar();
      return;
    }
    if (waited) {
      // The remote moved on from the box meanwhile: don't pull it back.
      if (!document.activeElement?.classList.contains('tab-bar-search-input')) return;
      this.handlers.onReleaseTabBar();
    }
    this.nav.focus(kept ?? first);
  }

  private cancelPendingFocus(): void {
    this.focusPending = false;
    this.focusWaitingInBox = false;
    this.focusQuietly = false;
    this.quietFocus = null;
    if (this.quietTimer !== null) window.clearTimeout(this.quietTimer);
    this.quietTimer = null;
  }

  // The pointer, a scroll, or the keys left the wait: what they reached stays.
  private viewerMoved(): void {
    if (this.focusQuietly) this.cancelPendingFocus();
  }

  // Waited long enough: the first result takes the focus Search still owns,
  // or, with none, the keys go up to the bar as from an empty search.
  private quietWaitExpired(): void {
    const first = this.firstResult();
    const owns = this.active && Focus.owner() === this.focusScope;
    this.cancelPendingFocus();
    if (!owns) return;
    if (first) this.nav.focus(first);
    else this.handlers.onRevealTabBar();
  }

  // What the result rendered for `key` is, read from what it showed, so a
  // list that changes position under it cannot change the answer.
  private focusTarget(key: string | null): FocusTarget | null {
    if (!key) return null;
    return { key, id: this.resolveKey(key)?.getAttribute('data-focus-id') ?? null };
  }

  // The key the target has among the results shown; null when it is gone or
  // more than one result now claims it.
  private currentKey(target: FocusTarget): string | null {
    const id = target.id;
    if (!id) return null;
    const one = <T>(matches: T[]): T | null => (matches.length === 1 ? matches[0] : null);
    if (id.startsWith('ch|')) {
      const channel = one(this.visibleChannels.filter(ch => channelFocusId(ch) === id));
      return channel ? `ch:${String(PlaylistService.indexOf(channel))}` : null;
    }
    if (id.startsWith('p|')) {
      const result = one(this.visiblePrograms.filter(r => programFocusId(r) === id));
      return result ? `p:${String(result.channelIndex)}:${String(result.programme.start.getTime())}` : null;
    }
    if (id.startsWith('v|')) {
      const vod = one(this.visibleMovies.filter(v => vodFocusId(v) === id));
      return vod ? `v:${vod.streamId}` : null;
    }
    const series = one(this.visibleSeries.filter(s => seriesFocusId(s) === id));
    return series ? `s:${series.seriesId}` : null;
  }

  // Results of the target's kind may still arrive.
  private targetPending(key: string): boolean {
    const engine = this.engine;
    if (engine.completingPartial !== null) return true;
    if (key.startsWith('v:') || key.startsWith('s:')) return !!engine.pendingIndex?.catalog || engine.catalogLoading;
    if (key.startsWith('p:')) return !!engine.pendingIndex?.programmes;
    return !!engine.pendingIndex?.channels || engine.channelsArriving();
  }

  private virtualRail<T>(
    title: string,
    key: string,
    items: T[],
    virtualizer: VirtualList,
    renderItem: (item: T) => ReturnType<typeof html>,
  ): ReturnType<typeof html> {
    const viewport = this.container.querySelector<HTMLElement>(
      `[data-search-virtual="${key}"]`,
    )?.clientWidth || SEARCH_RAIL_VIEWPORT;
    const range = virtualizer.getRange(items.length, viewport);
    this.railWindows.set(key, this.railWindow(items.length, range));
    // Left and Right stop at a section's ends; only Up and Down leave it.
    return html`
      <div class="catalog-rail" data-nav-container data-nav-leave-left="" data-nav-leave-right="">
        <h2 class="catalog-rail-title">${title}</h2>
        <div class="catalog-rail-track search-virtual-rail ${
               key === 'channels-rail' ? 'search-channel-rail' : ''
             }"
             data-edge-scroll data-search-virtual="${key}" data-search-axis="horizontal">
          <div class="search-virtual-rail-spacer"
               style="width:${virtualizer.getTotalSize(items.length)}px">
            ${items.slice(range.start, range.end).map((item, offset) => {
              const index = range.start + offset;
              return html`
                <div class="search-virtual-rail-cell"
                     data-key="${key}:${index}"
                     data-search-section="${key}" data-search-index="${index}"
                     style="left:${virtualizer.getItemOffset(index)}px">
                  ${renderItem(item)}
                </div>
              `;
            })}
          </div>
        </div>
      </div>
    `;
  }

  private virtualList<T>(
    title: string,
    key: string,
    items: T[],
    virtualizer: VirtualList,
    renderItem: (item: T, index: number) => ReturnType<typeof html>,
  ): ReturnType<typeof html> {
    const viewport = this.container.querySelector<HTMLElement>(
      `[data-search-virtual="${key}"]`,
    )?.clientHeight || SEARCH_LIST_VIEWPORT;
    const range = virtualizer.getRange(items.length, viewport);
    return html`
      <div class="search-virtual-section ${key === 'programmes' ? 'search-programs' : ''}" data-nav-container data-nav-leave-left="" data-nav-leave-right="">
        <h2 class="catalog-rail-title">${title}</h2>
        <div class="search-virtual-scroll"
             data-search-virtual="${key}" data-search-axis="vertical">
          <div class="search-virtual-list-spacer"
               style="height:${virtualizer.getTotalSize(items.length)}px">
            ${items.slice(range.start, range.end).map((item, offset) => {
              const index = range.start + offset;
              return html`
                <div class="search-virtual-list-cell"
                     data-key="${key}:${index}"
                     data-search-section="${key}" data-search-index="${index}"
                     style="top:${virtualizer.getItemOffset(index)}px">
                  ${renderItem(item, index)}
                </div>
              `;
            })}
          </div>
        </div>
      </div>
    `;
  }

  private channelTile(ch: Channel): ReturnType<typeof html> {
    const idx = PlaylistService.indexOf(ch);
    return html`
      <div class="catalog-tile search-channel-tile" data-focusable data-key="ch:${String(idx)}"
           data-focus-id="${channelFocusId(ch)}"
           data-channel-index="${String(idx)}">
        <div class="catalog-poster-wrap">${this.posters.cell(ch.name, ch.logo, 'logo')}${
          raw(channelLockBadge(ch))}</div>
        <div class="catalog-tile-name">${ch.name}</div>
      </div>
    `;
  }

  private movieTile(v: VodItem): ReturnType<typeof html> {
    return html`
      <div class="catalog-tile" data-focusable data-key="v:${v.streamId}" data-stream-id="${v.streamId}"
           data-focus-id="${vodFocusId(v)}">
        <div class="catalog-poster-wrap">${this.posters.cell(v.name, v.poster)}${
          raw(vodLockBadge(v))}</div>
        <div class="catalog-tile-name">${v.name}</div>
      </div>
    `;
  }

  private seriesTile(s: SeriesItem): ReturnType<typeof html> {
    return html`
      <div class="catalog-tile" data-focusable data-key="s:${s.seriesId}" data-series-id="${s.seriesId}"
           data-focus-id="${seriesFocusId(s)}">
        <div class="catalog-poster-wrap">${this.posters.cell(s.name, s.poster)}${
          raw(seriesLockBadge(s))}</div>
        <div class="catalog-tile-name">${s.name}</div>
      </div>
    `;
  }

  // Typing settled or AI alternatives arrived for the query shown: rank it
  // again, which only appends results and sections, so focus stays.
  private applyExpansion(key: string): void {
    // Shown AI results come from the AI's filter; the expansion waits for all results.
    if (!this.active || expansionQuery(this.query) !== key || this.askShownFor(this.query)) return;
    const preserveOffsets = !this.queryPending;
    this.cancelScheduledQuery();
    this.expansionGeneration = this.queryGeneration;
    void this.startQuery(this.queryGeneration, preserveOffsets);
  }

  // Where the focused result sits, when the keys drive a ring shown in the results.
  private focusAnchor(): { key: string; top: number } | null {
    if (Focus.owner() !== this.focusScope || InputMode.current !== 'keys' || this.focusScope.concealed) return null;
    const focused = this.nav.focused;
    const key = focused && this.container.contains(focused) ? focused.getAttribute('data-key') : null;
    return key && focused ? { key, top: focused.getBoundingClientRect().top } : null;
  }

  // Chromium 53 has no scroll anchoring: scroll a focused result that results
  // added above it pushed down back to where it was, when the view is
  // scrolled already or the result would leave it, and keep it above the hint.
  private keepFocusAnchor(anchor: { key: string; top: number }): void {
    const view = this.container.querySelector<HTMLElement>('.search-view');
    const moved = Array.prototype.filter.call(
      this.container.querySelectorAll('[data-key]'),
      (el: Element) => el.getAttribute('data-key') === anchor.key,
    )[0] as HTMLElement | undefined;
    if (!view || !moved) return;
    const box = moved.getBoundingClientRect();
    const bottom = view.getBoundingClientRect().bottom;
    const shift = box.top - anchor.top;
    if (shift && (view.scrollTop > 0 || box.bottom > bottom)) view.scrollTop += shift;
    // The hint's band can take the room the result sat in.
    const below = moved.getBoundingClientRect().bottom - bottom;
    if (below > 0) view.scrollTop += below;
  }

  private startQuery(generation: number, preserveOffsets = false): Promise<void> {
    return this.runWorkerQuery(generation, preserveOffsets).catch(error => {
      log.error(
        'Search result update failed',
        'event=search.results.update.failed',
        error,
      );
    });
  }

  private async runWorkerQuery(generation: number, preserveOffsets: boolean): Promise<void> {
    // A closed session has no worker to ask; reopening it runs the query.
    if (!this.active) return;
    const repost = this.engine.pendingRepost();
    if (repost) {
      // A new query must not leave the last one's results up to be picked.
      if (!preserveOffsets && this.query.trim()) {
        this.queryPending = true;
        this.render();
      }
      await repost;
      if (generation !== this.queryGeneration || !this.active) return;
    }
    const query = this.query;
    const engine = this.engine;
    const sessionId = engine.session;
    if (!query.trim()) return;
    // The repost's final query restores programs. Don't remove a focused row in the meantime.
    const keepProgram = (): boolean => preserveOffsets && engine.repostingChannels
      && Focus.owner() === this.focusScope && !!this.navKey()?.startsWith('p:');
    if (keepProgram()) return;
    const partial = engine.partialIndex();
    // Kept results stand until the whole index is back, as the hint would.
    if (engine.pendingIndex && (!partial || this.keptForResume)) {
      // The ready index runs this query; until then the hint stands in.
      engine.hintShown();
      this.render();
      this.applyPendingFocus();
      return;
    }
    if (!preserveOffsets) {
      this.queryPending = true;
      this.render();
    }
    let response: SearchQueryResponse | null = null;
    let recoveryAttempted = false;
    // A rebuild failed recently: rank on the main thread, quietly, until the delay passes.
    let retryPending = false;
    const lists = engine.indexedLists();
    const channels = PlaylistService.channels;
    try {
      if (engine.workerLost && !partial) {
        if (engine.repostingChannels) return;
        recoveryAttempted = true;
        retryPending = engine.recoveryRetryPending(sessionId);
        if (!retryPending) response = await engine.recoverWorkerQuery(sessionId, query, 'lost');
      } else {
        const { pending, worker } = engine.queryWorker(sessionId, query);
        response = await pending;
        engine.keepDelivered(response, worker);
      }
    } catch (error) {
      if (generation !== this.queryGeneration || sessionId !== engine.session || !this.active) return;
      if (engine.repostingChannels) {
        log.warn('Search worker query failed during channel refresh; retrying after refresh', error);
        return;
      }
      recoveryAttempted = true;
      retryPending = engine.recoveryRetryPending(sessionId);
      if (!retryPending) {
        log.error(
          'Search worker query failed; rebuilding its index',
          'event=search.worker.query.failed',
          'scope=unified',
          `session=${String(sessionId)}`,
          error,
        );
        response = await engine.recoverWorkerQuery(sessionId, query, 'query_failed');
      }
    }
    if (sessionId !== engine.session || !this.active) return;
    if (generation !== this.queryGeneration) {
      // A newly indexed source can overtake the channel reply. Only the
      // channel indices still refer to the same list while the fuller query runs.
      if (partial && response && this.queryPending && query === this.query
        && engine.completingPartial === this.queryGeneration && !engine.repostingChannels
        && channels === PlaylistService.channels && !this.askShownFor(query)) {
        const hits = engine.channelResults(response);
        if (hits.length) {
          this.showResults({ channels: hits, programs: [], movies: [], series: [] });
          this.expandedTerms = response.expanded ?? [];
          this.queryPending = false;
          this.resetVirtualOffsets();
          this.render();
          this.applyPendingFocus();
        }
      }
      return;
    }
    // The refresh reruns the latest query; only that query should rebuild a lost worker.
    if (keepProgram() || (!response && engine.repostingChannels)) return;
    if (!response && !recoveryAttempted) {
      retryPending = engine.recoveryRetryPending(sessionId);
    }
    if (!response && !recoveryAttempted && !retryPending) {
      log.warn(
        'Search worker lost its index; rebuilding it',
        'event=search.worker.index.missing',
        'scope=unified',
        `session=${String(sessionId)}`,
      );
      response = await engine.recoverWorkerQuery(sessionId, query, 'missing');
      if (generation !== this.queryGeneration || sessionId !== engine.session || !this.active) {
        return;
      }
    }
    // AI results stand until the query changes or the viewer leaves them.
    if (this.askShownFor(query) && await this.refreshAsk(generation, sessionId, preserveOffsets)) return;
    if (response && engine.listsMoved(lists)) {
      // The lists changed under the reply, so its indices may not map onto them.
      return this.runWorkerQuery(generation, preserveOffsets);
    }
    if (response) {
      const answer = response;
      this.applyQueryResponse(answer, () => engine.workerResults(answer));
      this.catalogQuery = query;
    } else {
      if (!retryPending) {
        log.warn(
          'Worker search failed; using main-thread fallback',
          'event=search.worker.fallback.used',
          'scope=unified',
          `session=${String(sessionId)}`,
        );
      }
      const movies = this.visibleMovies;
      const series = this.visibleSeries;
      if (!await engine.ensureProgramIndex()) return;
      if (generation !== this.queryGeneration || sessionId !== engine.session || !this.active) return;
      const local = engine.queryLocally(query);
      this.applyQueryResponse(local, () => engine.localResults(local));
      // A record cannot rank here, so the worker's last answer to this query stands.
      if (this.catalogQuery === query) {
        const records = engine.catalogRecords();
        if (records.movies) this.visibleMovies = movies;
        if (records.series) this.visibleSeries = series;
      } else {
        this.catalogQuery = null;
      }
    }
    this.queryPending = false;
    if (generation === this.queryGeneration) this.engine.clearCompletion();
    if (!preserveOffsets) this.resetVirtualOffsets();
    // Measured right before the render, so a key pressed while it ranked counts.
    const anchor = generation === this.expansionGeneration ? this.focusAnchor() : null;
    this.renderKeepingFocus(preserveOffsets, anchor);
    this.applyPendingFocus();
    // Typing settled while this unsettled ranking ran, so the settled one the
    // pause asked for found no answer to check yet: run it now.
    const settledKey = this.moreWhenSettled;
    if (settledKey !== null && this.expansion.settledOn(query)) {
      void Promise.resolve().then(() => this.applyExpansion(settledKey));
    }
  }

  private renderKeepingFocus(
    preserveOffsets: boolean,
    anchor: { key: string; top: number } | null = null,
  ): void {
    const focused = preserveOffsets
      && Focus.owner() === this.focusScope
      && this.nav.focused
      && this.container.contains(this.nav.focused)
      ? this.nav.focused
      : null;
    const focusedKey = focused?.dataset.key ?? null;
    const activeRing = InputMode.current === 'keys' && !this.focusScope.concealed;
    this.render();
    if (anchor) this.keepFocusAnchor(anchor);
    if (focused && (!this.nav.focused || !this.container.contains(this.nav.focused))) {
      if (activeRing) {
        const replacement = (focusedKey ? this.revealFocusedKey(focusedKey) : null) ?? this.firstResult();
        if (replacement) this.nav.focus(replacement);
        else this.handlers.onRevealTabBar();
      } else {
        const replacement = (focusedKey ? this.resolveKey(focusedKey) : null) ?? this.firstResult();
        this.nav.focused = replacement;
        this.focusScope.track(replacement?.dataset.key ?? null);
      }
    }
  }

  private revealFocusedKey(key: string): HTMLElement | null {
    const found = this.resolveKey(key);
    if (found) return found;
    let section: 'channels-rail' | 'programmes' | 'movies' | 'series' | null = null;
    let index = -1;
    if (key.startsWith('ch:')) {
      const chIdx = parseInt(key.slice(3), 10);
      section = 'channels-rail';
      index = this.visibleChannels.findIndex(ch => PlaylistService.indexOf(ch) === chIdx);
    } else if (key.startsWith('v:')) {
      const streamId = key.slice(2);
      section = 'movies';
      index = this.visibleMovies.findIndex(v => v.streamId === streamId);
    } else if (key.startsWith('s:')) {
      const seriesId = key.slice(2);
      section = 'series';
      index = this.visibleSeries.findIndex(s => s.seriesId === seriesId);
    } else if (key.startsWith('p:')) {
      const parts = key.slice(2).split(':');
      const chIdx = parseInt(parts[0], 10);
      const startMs = parseInt(parts[1], 10);
      section = 'programmes';
      index = this.visiblePrograms.findIndex(
        r => r.channelIndex === chIdx && r.programme.start.getTime() === startMs,
      );
    }
    if (!section || index < 0) return null;
    const horizontal = section !== 'programmes';
    const scroll = this.container.querySelector<HTMLElement>(`[data-search-virtual="${section}"]`);
    this.virtualizers()[section].ensureVisible(
      index,
      horizontal
        ? this.railContentWidth(scroll)
        : scroll?.clientHeight || SEARCH_LIST_VIEWPORT,
    );
    this.render();
    return this.resolveKey(key);
  }


  private applyQueryResponse(response: SearchQueryResponse, results: () => ResultLists): void {
    this.expandedTerms = response.expanded ?? [];
    this.moreWhenSettled = response.moreWhenSettled ? expansionQuery(this.query) : null;
    this.showResults(results());
  }

  private showResults(results: ResultLists): void {
    this.resultsQuery = this.query.trim();
    this.visibleChannels = results.channels;
    this.visiblePrograms = results.programs;
    this.visibleMovies = results.movies;
    this.visibleSeries = results.series;
  }

  private clearResults(): void {
    this.resultsQuery = null;
    this.keptForResume = false;
    this.catalogQuery = null;
    this.moreWhenSettled = null;
    this.expandedTerms = [];
    this.sectionOrder = [];
    this.visibleChannels = [];
    this.visiblePrograms = [];
    this.visibleMovies = [];
    this.visibleSeries = [];
    this.queryPending = false;
    this.resetVirtualOffsets();
  }

  private programRow(result: ProgramResult, index: number): ReturnType<typeof html> {
    const { channel, programme } = result;
    const now = Date.now();
    const state = programme.stop.getTime() <= now ? 'past' : programme.start.getTime() > now ? 'future' : 'live';
    const day = formatDayLabel(programme.start);
    const action = state === 'live'
      ? t('search.liveNow')
      : state === 'future'
        ? (ReminderService.has(channelKey(channel), programme.start.getTime()) ? t('search.reminderSet') : t('search.setReminder'))
        : XtreamArchiveService.isAvailable(channel, programme.start.getTime(), Date.now(), programme.catchupId) ? t('search.catchUp') : t('search.openChannel');
    return html`
      <div class="search-program-row state-${state}" data-focusable
           data-key="p:${String(result.channelIndex)}:${String(programme.start.getTime())}"
           data-focus-id="${programFocusId(result)}" data-program-index="${String(index)}">
        <div class="search-program-time">${day.weekday} ${day.date}<br>${formatTime(programme.start)}</div>
        <div class="search-program-body">
          <div class="search-program-title">${programTitle(programView(liveSource(channel), programme))}</div>
          <div class="search-program-channel">${channel.name}${programGenreText(programme)}</div>
        </div>
        <div class="search-program-action">${action}</div>
      </div>
    `;
  }

  private async activateProgram(index: number, query: string): Promise<void> {
    const result = this.visiblePrograms[index];
    if (!result) return;
    const { channel, programme } = result;
    const now = Date.now();
    if (programme.start.getTime() > now) {
      const key = channelKey(channel);
      const startMs = programme.start.getTime();
      if (ReminderService.has(key, startMs)) {
        ReminderService.remove(key, startMs);
        showToast(t('epg.reminderRemoved'));
      } else {
        ReminderService.add({
          channelKey: key,
          channelName: channel.name,
          playlistIds: channel.playlistIds.slice(),
          epgSourceUrl: EpgService.getSourceUrl(channel) ?? undefined,
          title: programme.title,
          startMs,
          stopMs: programme.stop.getTime(),
        });
        showToast(t('epg.reminderSet'));
      }
      this.render();
      return;
    }

    // A stream id alone, kept for every Xtream channel, is no catch-up.
    if (programme.stop.getTime() <= now && channel.catchupAccountId && channel.catchupStreamId
      && hasCatchup(channel) && (!!programme.catchupId || !catchupNeedsId(channel))) {
      await XtreamArchiveService.load(channel);
      if (!XtreamArchiveService.isAvailable(channel, programme.start.getTime(), Date.now(), programme.catchupId)) {
        showToast(t('epg.catchupUnavailable'));
        this.render();
        return;
      }
    }

    if (programme.stop.getTime() <= now &&
        XtreamArchiveService.isAvailable(channel, programme.start.getTime(), Date.now(), programme.catchupId)) {
      const key = channelKey(channel);
      const found = findCatchupProgress(StorageService.getCatchupProgressList(key), catchupProgramme(programme));
      const progress = found && !found.completed ? found : undefined;
      if (progress) {
        this.resumePrompt.show(programme.title, progress.position, {
          onResume: () => this.playProgram(result, query, progress.position),
          onStartOver: () => {
            StorageService.clearCatchupProgress(key, catchupProgramme(programme));
            this.playProgram(result, query);
          },
          onCancel: () => { /* keep Search open */ },
        });
        return;
      }
    }
    this.playProgram(result, query);
  }

  private playProgram(result: ProgramResult, query: string, resumeSecs?: number): void {
    const { channel, channelIndex, programme } = result;
    rememberQuery(query, liveParentalRequest(channel));
    let catchup: CatchupInfo | undefined;
    if (programme.stop.getTime() <= Date.now() &&
        XtreamArchiveService.isAvailable(channel, programme.start.getTime(), Date.now(), programme.catchupId)) {
      catchup = {
        start: Math.floor(programme.start.getTime() / 1000),
        end: Math.floor(programme.stop.getTime() / 1000),
        title: programme.title,
        description: programme.description,
        icon: programme.icon,
        ...(programme.catchupId ? { catchupId: programme.catchupId } : {}),
        epgSourceUrl: EpgService.getSourceUrl(channel) ?? undefined,
        resumeSecs,
      };
    }
    this.handlers.onPlayChannel(channelIndex, catchup);
  }

  // The program rows on screen translate once the results stop changing; a
  // pending query shows none, so typing sends nothing.
  private showTranslations(): void {
    const scroller = this.container.querySelector<HTMLElement>('[data-search-virtual="programmes"]');
    if (!scroller || !ProgramTranslation.active || !this.active || !inShownView(this.container)) {
      this.releaseTranslation();
      return;
    }
    const viewport = scroller.clientHeight || SEARCH_LIST_VIEWPORT;
    const range = this.programVirtualizer.getVisibleRange(this.visiblePrograms.length, viewport);
    ProgramTranslation.show(this, this.visiblePrograms.slice(range.start, range.end)
      .map(result => ({ source: liveSource(result.channel), text: result.programme })));
  }

  private render(): void {
    this.syncProgramStride();
    const q = this.query.trim();
    const hasResults = this.visibleChannels.length > 0 || this.visiblePrograms.length > 0
      || this.visibleMovies.length > 0 || this.visibleSeries.length > 0;
    const programSection = this.visiblePrograms.length
      ? this.virtualList(
          t('search.programs'),
          'programmes',
          this.visiblePrograms,
          this.programVirtualizer,
          (result, index) => this.programRow(result, index),
        )
      : '';

    // Channels, movies, and series are horizontal tile rails; EPG programs use
    // compact rows so their metadata remains readable.
    const partial = this.engine.partialIndex();
    const moreComing = partial || this.engine.channelsArriving();
    const sectionsShown = (): Array<ReturnType<typeof html>> => {
      const sections: Record<string, ReturnType<typeof html>> = {};
      if (this.visibleChannels.length) {
        sections['channels-rail'] = this.virtualRail(
          t('common.channels'),
          'channels-rail',
          this.visibleChannels,
          this.channelRailVirtualizer,
          (ch) => this.channelTile(ch),
        );
      }
      if (programSection) sections.programmes = programSection;
      if (this.visibleMovies.length) {
        sections.movies = this.virtualRail(
          t('common.movies'),
          'movies',
          this.visibleMovies,
          this.movieVirtualizer,
          (v) => this.movieTile(v),
        );
      }
      if (this.visibleSeries.length) {
        sections.series = this.virtualRail(
          t('common.series'),
          'series',
          this.visibleSeries,
          this.seriesVirtualizer,
          (s) => this.seriesTile(s),
        );
      }
      this.placeSections(Object.keys(sections));
      return this.sectionOrder.map(key => sections[key]);
    };
    const askShown = this.askShownFor(q);
    const settled = !this.engine.pendingIndex && !this.queryPending && !this.engine.channelsArriving();
    // Kept up while the results it replaced or restored load, so its focus holds.
    const askHeld = this.ask.phase !== 'idle' || this.askUsedFor === q;
    const askBar = q && (askShown || ((settled || askHeld) && this.askOffered(q)))
      ? this.askBar(q)
      : '';
    const resultsBody = !q
      ? html``
      : askShown
        ? (hasResults ? html`${sectionsShown()}` : html`<p class="catalog-hint search-empty">${
            this.engine.pendingIndex || this.queryPending ? t('search.preparing') : t('search.empty')
          }</p>`)
      : this.engine.pendingIndex && !this.keptForResume && (!partial || (!hasResults && !this.queryPending))
        ? html`<p class="catalog-hint search-empty">${t('search.preparing')}</p>`
      : this.queryPending
        ? html``
        : !hasResults && this.engine.channelsArriving()
        ? html`<p class="catalog-hint search-loading-more">${t('common.loading')}</p>`
        : !hasResults
        ? html`<p class="catalog-hint search-empty">${t('search.empty')}</p>`
        : html`${sectionsShown()}`;

    // AI results come from the AI's filter, not the expanded query, so its note stays hidden.
    const hinted = !!q && hasResults && !askShown && !this.queryPending && this.expandedTerms.length > 0;
    // The query box lives in the tab bar; this view renders results only.
    morph(this.container, html`
      <div class="search-view ${hinted ? 'search-view-hinted' : ''}" data-nav-container data-search-query="${q}"
           data-search-pending="${this.queryPending ? 'true' : 'false'}"
           data-search-partial="${moreComing ? 'true' : 'false'}">
        <div class="search-results">${askBar}${resultsBody}${!askShown && moreComing && q && hasResults && !this.queryPending
          ? html`<p class="catalog-hint search-loading-more">${t('common.loading')}</p>`
          : ''}</div>
      </div>
      ${hinted
        ? html`<p class="catalog-hint search-expanded" data-key="search-expanded">${t('search.includingResults', {
          terms: this.expandedTerms.join(t('common.listSeparator')),
        })}</p>`
        : ''}
    `);
    this.restoreVirtualOffsets();
    this.showTranslations();
  }

  private static readonly SECTION_ORDER = ['channels-rail', 'programmes', 'movies', 'series'];

  // Sections keep their place while an expansion reranks the query; one it
  // adds comes after them, so nothing appears above focus.
  private placeSections(present: string[]): void {
    const fresh = Search.SECTION_ORDER.filter(key => present.indexOf(key) >= 0);
    if (this.queryGeneration !== this.expansionGeneration) {
      this.sectionOrder = fresh;
      return;
    }
    const kept = this.sectionOrder.filter(key => present.indexOf(key) >= 0);
    this.sectionOrder = kept.concat(fresh.filter(key => kept.indexOf(key) < 0));
  }

  private createVirtualizer(
    itemSize: number,
    overscan: number,
    viewport: number,
  ): VirtualList {
    return new VirtualList({
      itemSize,
      overscan,
      fallbackViewportSize: viewport,
    });
  }

  // Program rows grow with the text size, so their stride follows it. Reading
  // the computed style is costly; redo it only when the text size changes.
  private syncProgramStride(): void {
    const textSize = document.documentElement.dataset.textSize ?? '';
    if (textSize === this.programTextSize) return;
    this.programTextSize = textSize;
    const stride = programRowStride(fontScale());
    if (stride === this.programStride) return;
    const offset = this.programVirtualizer.scrollOffset * stride / this.programStride;
    this.programVirtualizer = this.createVirtualizer(stride, SEARCH_ROW_OVERSCAN, SEARCH_LIST_VIEWPORT);
    this.programVirtualizer.setScrollOffset(offset);
    this.programStride = stride;
  }

  private virtualizers(): Record<string, VirtualList> {
    this.syncProgramStride();
    return {
      programmes: this.programVirtualizer,
      'channels-rail': this.channelRailVirtualizer,
      movies: this.movieVirtualizer,
      series: this.seriesVirtualizer,
    };
  }

  private resetVirtualOffsets(): void {
    const virtualizers = this.virtualizers();
    Object.keys(virtualizers).forEach(key => virtualizers[key].setScrollOffset(0));
    this.container.querySelectorAll<HTMLElement>('[data-search-virtual]').forEach((el) => {
      const axis = el.dataset.searchAxis === 'horizontal' ? 'horizontal' : 'vertical';
      this.scrollGuard.syncOffset(el, axis, 0);
    });
  }

  private restoreVirtualOffsets(): void {
    const virtualizers = this.virtualizers();
    Object.keys(virtualizers).forEach((key) => {
      const el = this.container.querySelector<HTMLElement>(`[data-search-virtual="${key}"]`);
      if (!el) return;
      const offset = virtualizers[key].scrollOffset;
      const axis = el.dataset.searchAxis === 'horizontal' ? 'horizontal' : 'vertical';
      this.scrollGuard.syncOffset(el, axis, offset);
    });
  }

  private onVirtualScroll(event: Event): void {
    const target = event.target as HTMLElement;
    const key = target.dataset.searchVirtual;
    if (!key) return;
    const virtualizer = this.virtualizers()[key];
    if (!virtualizer) return;
    const axis: VirtualScrollAxis = target.dataset.searchAxis === 'horizontal'
      ? 'horizontal'
      : 'vertical';
    const offset = this.scrollGuard.readUserOffset(target, axis);
    if (offset === null) return;
    this.viewerMoved();
    virtualizer.setScrollOffset(offset);
    if (this.scrollFrame !== null) return;
    this.scrollFrame = requestAnimationFrame(() => {
      this.scrollFrame = null;
      const latest = this.scrollGuard.readUserOffset(target, axis);
      if (latest !== null) virtualizer.setScrollOffset(latest);
      if (axis === 'horizontal' && this.railWindows.get(key) === this.railWindow(
        this.resultCount(key),
        virtualizer.getRange(this.resultCount(key), target.clientWidth || SEARCH_RAIL_VIEWPORT),
      )) return;
      this.render();
    });
  }

  private railWindow(count: number, range: { start: number; end: number }): string {
    return `${String(count)}:${String(range.start)}:${String(range.end)}`;
  }

  private moveVirtualFocus(action: Action): boolean {
    const focused = this.nav.focused;
    // Focus a re-render removed recovers through the nav first.
    if (!focused || !this.container.contains(focused)) return false;
    const cell = focused.closest<HTMLElement>('[data-search-section]');
    const key = cell?.dataset.searchSection;
    const rawIndex = cell?.dataset.searchIndex;
    if (!key || rawIndex === undefined) return false;
    const horizontal = key === 'channels-rail' || key === 'movies' || key === 'series';
    if ((horizontal && action !== 'left' && action !== 'right')
        || (!horizontal && action !== 'up' && action !== 'down')) return false;
    const next = parseInt(rawIndex, 10) + (action === 'left' || action === 'up' ? -1 : 1);
    if (next < 0 || next >= this.resultCount(key)) return false;
    const scroll = this.container.querySelector<HTMLElement>(`[data-search-virtual="${key}"]`);
    const virtualizer = this.virtualizers()[key];
    virtualizer.ensureVisible(
      next,
      horizontal
        ? this.railContentWidth(scroll)
        : scroll?.clientHeight || SEARCH_LIST_VIEWPORT,
    );
    this.render();
    this.nav.focus(
      this.container.querySelector<HTMLElement>(
        `[data-search-section="${key}"][data-search-index="${next}"] [data-focusable]`,
      ),
    );
    return true;
  }

  // Item offsets start after the rail's padding, so a tile kept in view
  // rests on the left keyline and clears the right edge's ring gutter.
  private railContentWidth(rail: HTMLElement | null): number {
    if (!rail?.clientWidth) return SEARCH_RAIL_VIEWPORT;
    const style = getComputedStyle(rail);
    return rail.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
  }

  private resultCount(key: string): number {
    if (key === 'channels-rail') return this.visibleChannels.length;
    if (key === 'programmes') return this.visiblePrograms.length;
    if (key === 'movies') return this.visibleMovies.length;
    return this.visibleSeries.length;
  }

  private askShownFor(query: string): boolean {
    return this.ask.phase === 'shown' && this.ask.query === query.trim();
  }

  // Offered for every settled query, and kept for one the AI already searched.
  private askOffered(query: string): boolean {
    if (!LlmService.isReady(SEARCH_ASK_FEATURE)) return false;
    // A query the AI already searched keeps its button while the index rebuilds.
    if (this.ask.phase !== 'idle' || this.askUsedFor === query) return true;
    return !this.engine.pendingIndex;
  }

  // A compact action at the right of the results' first line: beside the first
  // section heading, or beside the AI summary or failure note when one shows.
  private askBar(query: string): ReturnType<typeof html> {
    const ask = this.ask;
    const mine = ask.phase !== 'idle' && ask.query === query;
    const shown = mine && ask.phase === 'shown';
    const loading = mine && ask.phase === 'loading';
    const line = mine && ask.phase === 'shown'
      ? this.askSummary(ask.filter)
      : mine && ask.phase === 'failed'
        ? (ask.reason === 'cap' || ask.reason === 'quota' ? t('search.aiLimit') : t('search.aiFailed'))
        : '';
    return html`
      <div class="search-ask" data-key="ask-bar" data-nav-container
           data-nav-leave-left="" data-nav-leave-right="" data-search-ask-state="${ask.phase}">
        ${line ? html`<p class="search-ask-line ${shown ? 'search-ask-summary' : 'search-ask-note'}">${
          shown ? html`<span class="catalog-action-icon">${raw(AI_ICON)}</span>` : ''}${line}</p>` : ''}
        <div class="search-ask-anchor">
          <button class="btn catalog-collection-button search-ask-action" type="button"
                  data-focusable data-key="ask"
                  data-search-ask="${shown ? 'exit' : loading ? 'loading' : 'run'}">
            ${shown ? '' : html`<span class="catalog-action-icon">${raw(AI_ICON)}</span>`}
            <span class="search-ask-label">${
              shown ? t('search.aiShowAll') : loading ? t('search.aiLoading') : t('search.aiAction', { query })
            }</span>
          </button>
        </div>
      </div>
    `;
  }

  private askSummary(filter: AskFilter): string {
    const typeLabels: Record<AskType, string> = {
      channel: t('common.channels'),
      program: t('search.programs'),
      movie: t('common.movies'),
      series: t('common.series'),
    };
    // The section headings already name the kinds of results, so the kinds
    // show only when the AI understood nothing else.
    const parts: string[] = [];
    // A group and a genre of the same name (both "Sports") are named once; both still filter.
    const named = new Set<string>();
    for (const label of [...filter.groups, ...filter.categories, ...filter.genres]) {
      const key = label.trim().toLowerCase();
      if (named.has(key)) continue;
      named.add(key);
      parts.push(label);
    }
    const time = askTimeLabel(filter);
    if (time) parts.push(time);
    for (const keyword of filter.keywords) parts.push(t('search.aiQuoted', { text: keyword }));
    if (!parts.length) for (const type of filter.types) parts.push(typeLabels[type]);
    return [t('search.aiSearch'), ...parts].join(' · ');
  }

  private onAskAction(el: HTMLElement): void {
    const action = el.dataset.searchAsk;
    if (action === 'run') void this.runAsk();
    else if (action === 'exit') this.exitAsk();
  }

  private cancelAsk(): void {
    this.askSeq++;
    this.askController?.abort();
    this.askController = null;
    this.ask = { phase: 'idle' };
  }

  // A new query leaves the AI search of the old one.
  private leaveAskFor(query: string): void {
    const trimmed = query.trim();
    if (this.askUsedFor !== null && this.askUsedFor !== trimmed) this.askUsedFor = null;
    if (this.ask.phase !== 'idle' && this.ask.query !== trimmed) this.cancelAsk();
  }

  private exitAsk(): void {
    const shown = this.ask.phase === 'shown';
    this.cancelAsk();
    if (!shown) {
      this.render();
      return;
    }
    this.clearResults();
    this.render();
    // The focused result may not be among all results; the button stays.
    const button = this.container.querySelector<HTMLElement>('[data-search-ask]');
    if (button) this.nav.focus(button);
    else this.handlers.onRevealTabBar();
    void this.startQuery(++this.queryGeneration);
  }

  private async runAsk(): Promise<void> {
    const query = this.query.trim();
    if (!query) return;
    this.cancelAsk();
    const seq = this.askSeq;
    const controller = new AbortController();
    this.askController = controller;
    this.askUsedFor = query;
    const sessionId = this.engine.session;
    const account = this.account;
    const current = (): boolean => seq === this.askSeq && this.active
      && sessionId === this.engine.session && this.query.trim() === query;
    const stopped = (): void => {
      log.info('AI search canceled', 'event=search.ask.outcome', 'outcome=cancelled');
    };
    this.ask = { phase: 'loading', query };
    this.render();
    const types: AskType[] = account ? ['channel', 'program', 'movie', 'series'] : ['channel', 'program'];
    let filter: AskFilter | null = null;
    try {
      const catalog = account ? await askCatalogCategories(account, controller.signal) : null;
      const names = current() ? await this.engine.askNames(current) : null;
      if (!names || !current()) return stopped();
      const reply = await askSearch(query, types, {
        groups: names.groups,
        categories: catalog ? catalog.names : [],
        genres: names.genres,
      }, controller.signal);
      if (!current()) return stopped();
      filter = reply.filter;
      const results = await this.engine.askResults(filter, account, catalog, sessionId, controller.signal, current);
      if (!results || !current()) return stopped();
      this.ask = { phase: 'shown', query, filter, catalog };
      this.askController = null;
      this.showResults(results);
      this.queryPending = false;
      this.resetVirtualOffsets();
      this.render();
      this.rememberAsk(query, results);
      const count = results.channels.length + results.programs.length
        + results.movies.length + results.series.length;
      log.info(
        'AI search applied',
        'event=search.ask.outcome',
        `outcome=${count ? 'results' : 'empty'}`,
        `types=${String(filter.types.length)}`,
        `filters=${String(filter.groups.length + filter.categories.length + filter.genres.length)}`,
        `time=${filter.time}`,
        `keywords=${String(filter.keywords.length)}`,
        `dropped=${String(reply.dropped)}`,
        `cached=${reply.cached ? 1 : 0}`,
        `results=${String(count)}`,
      );
    } catch (error) {
      if (!current()) return stopped();
      const reason = error instanceof LlmError ? error.reason : filter ? 'results' : 'error';
      this.askController = null;
      this.ask = { phase: 'failed', query, reason };
      this.render();
      log.warn('AI search failed', 'event=search.ask.outcome', 'outcome=failed', `reason=${reason}`);
    }
  }

  // An AI search is a search the viewer ran, so it joins recent searches,
  // unless it showed PIN-guarded content.
  private rememberAsk(query: string, results: ResultLists): void {
    if (ParentalControlService.enabled) {
      const guarded = results.channels.some(channel => ParentalControlService.protects(liveParentalRequest(channel)))
        || results.programs.some(result => ParentalControlService.protects(liveParentalRequest(result.channel)))
        || results.movies.some(item => ParentalControlService.protects(
          catalogParentalRequest('vod', { ...item, id: item.streamId })))
        || results.series.some(item => ParentalControlService.protects(
          catalogParentalRequest('series', { ...item, id: item.seriesId })));
      if (guarded) return;
    }
    StorageService.addSearchHistory(query);
  }

  // The lists changed under shown AI results: the stored filter runs again on
  // them, without asking the AI, so no result points at a moved channel.
  private async refreshAsk(generation: number, sessionId: number, preserveOffsets: boolean): Promise<boolean> {
    const ask = this.ask;
    if (ask.phase !== 'shown') return false;
    const current = (): boolean => this.ask === ask && generation === this.queryGeneration
      && sessionId === this.engine.session && this.active;
    this.askController?.abort();
    const controller = new AbortController();
    this.askController = controller;
    let results: ResultLists | null = null;
    try {
      // A name locked or gone since the AI picked it leaves the filter.
      const names = await this.engine.askNames(current);
      if (names) {
        const groups = new Set(names.groups);
        const catalog = ask.catalog && this.account ? unlockedCategories(this.account, ask.catalog) : ask.catalog;
        ask.catalog = catalog;
        const before = ask.filter;
        ask.filter = {
          ...ask.filter,
          groups: ask.filter.groups.filter(group => groups.has(group)),
          genres: ask.filter.genres.filter(genre => names.genres.indexOf(genre) >= 0),
          categories: ask.filter.categories.filter(name => !!catalog && catalog.names.indexOf(name) >= 0),
        };
        const named = (filter: AskFilter): number => filter.groups.length + filter.categories.length + filter.genres.length;
        // A filter left with neither names nor keywords would show everything.
        results = named(before) > 0 && !named(ask.filter) && !ask.filter.keywords.length
          ? { channels: [], programs: [], movies: [], series: [] }
          : await this.engine.askResults(ask.filter, this.account, catalog, sessionId, controller.signal, current);
      }
    } catch {
      results = null;
    }
    if (this.askController === controller) this.askController = null;
    if (!current()) return true;
    if (!results) {
      log.warn('AI search results could not be updated', 'event=search.ask.outcome', 'outcome=failed', 'reason=results');
      this.ask = { phase: 'failed', query: ask.query, reason: 'results' };
      return false;
    }
    this.showResults(results);
    this.queryPending = false;
    if (!preserveOffsets) this.resetVirtualOffsets();
    this.renderKeepingFocus(preserveOffsets);
    this.applyPendingFocus();
    return true;
  }

  private cancelScheduledQuery(): void {
    this.queryGeneration++;
    if (this.queryFrame !== null) cancelAnimationFrame(this.queryFrame);
    this.queryFrame = null;
  }
}

// What each result is, apart from where it sits in a list: a channel by its
// exact stream, so a copy on another account or with another token differs.
function channelFocusId(channel: Channel): string {
  return `ch|${channelExactStreamKey(channel)}`;
}

function programFocusId(result: ProgramResult): string {
  return `p|${channelExactStreamKey(result.channel)}|${String(result.programme.start.getTime())}`;
}

function vodFocusId(vod: VodItem): string {
  return `v|${vod.accountId}|${vod.streamId}`;
}

function seriesFocusId(series: SeriesItem): string {
  return `s|${series.accountId}|${series.seriesId}`;
}

// A query that led to PIN-guarded content stays out of recent searches, which
// anyone can see once the session is locked again (or the PIN was canceled).
function rememberQuery(query: string, request: Parameters<typeof ParentalControlService.protects>[0]): void {
  if (!ParentalControlService.protects(request)) StorageService.addSearchHistory(query);
}

const WEEKDAY_LABELS = [
  'weekday.0', 'weekday.1', 'weekday.2', 'weekday.3', 'weekday.4', 'weekday.5', 'weekday.6',
] as const;

function hourLabel(hour: number): string {
  return `${hour < 10 ? '0' : ''}${String(hour)}:00`;
}

function askTimeLabel(filter: AskFilter): string {
  let day = '';
  switch (filter.time) {
    case 'any': break;
    case 'now': return t('search.liveNow');
    case 'today': day = t('common.today'); break;
    case 'tonight': day = t('search.timeTonight'); break;
    case 'tomorrow': day = t('common.tomorrow'); break;
    case 'yesterday': day = t('search.timeYesterday'); break;
    case 'weekend': day = t('search.timeWeekend'); break;
    case 'this_week': day = t('search.timeThisWeek'); break;
    default: day = t(WEEKDAY_LABELS[askWeekday(filter.time)]);
  }
  // Tonight with no hours names its own; a range a clock change skips names none.
  const now = Date.now();
  const plan = filter.fromHour < 0 && filter.toHour < 0
    ? null
    : askPlan(filter.time, filter.fromHour, filter.toHour, now);
  const windows = askWindows(filter.time, filter.fromHour, filter.toHour, now);
  if (!plan || (windows && !windows.length)) return day;
  const hours = plan.hours;
  const single = filter.fromHour >= 0
    && (filter.toHour === filter.fromHour || (filter.fromHour === 24 && filter.toHour < 0));
  const label = single
    ? hourLabel(hours[0] % 24)
    : `${hourLabel(hours[0] % 24)}–${hourLabel(hours[1] > 24 ? hours[1] - 24 : hours[1])}`;
  return day ? `${day} ${label}` : label;
}
