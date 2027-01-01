import type { Action, Channel, Programme } from '../types';
import { html, inShownView, raw, type Safe } from '../utils/dom';
import { morph } from '../utils/morph';
import { PlaylistService } from '../services/playlist-service';
import { EpgService } from '../services/epg-service';
import { themeRevision } from '../services/theme-service';
import { ReminderService } from '../services/reminder-service';
import { XtreamArchiveService } from '../services/xtream-archive';
import { ParentalControlService } from '../services/parental-control';
import { formatTime, formatDayLabel, displayTzRevision, formatDuration } from '../utils/time';
import {
  GuideTimeline,
  type MoveResult,
  type PointResult,
  type Rect,
  type TimelineMove,
  type TimelineSource,
} from './guide-timeline';
import { TimelineView } from './guide-timeline-view';
import { ChannelLogoLoader } from './channel-logo-loader';
import { CONFIG } from '../config';
import { bellIcon, CHEVRON_LEFT_ICON, CHEVRON_RIGHT_ICON, REPLAY_ICON } from './icons';
import { okHint } from './key-hints';
import { liveSource, ProgramTranslation, programDescription, programTitleLabel, programView, translateHint, type TranslationItem } from './program-translation';
import { channelLockState } from './parental-badge';
import { getLocale, t, tp } from '../i18n';
import { liveBadge } from './live-badge';
import { Focus } from '../navigation/focus-scope';
import { InputMode } from '../navigation/input-mode';
import { recheckEdgeScroll, setEdgeScroller, type EdgeAxis, type EdgeScroller, type EdgeStep } from '../navigation/edge-scroll';
import {
  guidePreviewIdle,
  guidePreviewSlot,
  livePreviewOverlay,
  livePreviewProgress,
  previewPrograms,
  replayPreview,
  minutesLeft,
} from './live-preview-markup';
import { PANE_SETTLE_MS, previewPlays, type GuideFrame, type GuideHost, type GuideLayoutView, type GuideState, type RingProgramme, type VisibleChannel } from './guide-layout';

const RING_MS = 160;

function sameRect(a: Rect | null, b: Rect | null): boolean {
  return a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);
}

// CSS ease-out, cubic-bezier(0, 0, 0.58, 1), at time fraction t.
function easeOut(t: number): number {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 20; i++) {
    const u = (lo + hi) / 2;
    if (3 * (1 - u) * u * u * 0.58 + u * u * u < t) lo = u;
    else hi = u;
  }
  const u = (lo + hi) / 2;
  return 3 * (1 - u) * u * u + u * u * u;
}

const TIMELINE_HEIGHT_FALLBACK = 744;
const WHEEL_STEP_MS = 80;
const WHEEL_POINTER_SLOP = 8;
const TIMELINE_MOVES: Partial<Record<Action, TimelineMove>> = {
  up: 'up',
  down: 'down',
  left: 'left',
  right: 'right',
  channel_up: 'page-up',
  channel_down: 'page-down',
};

// The Timeline: channels and programmes share one layer so they scroll as one.
// GuideTimeline works out what shows where and TimelineView draws it; this
// feeds them the guide and takes the keys and the pointer.
export class TimelineLayout implements GuideLayoutView {
  private readonly container: HTMLElement;
  private readonly state: GuideState;
  private readonly timeline: GuideTimeline;
  private readonly timelineView: TimelineView;
  private readonly detailLogos = new ChannelLogoLoader();
  private timelineReady = false;
  private timelineRowsRef: VisibleChannel[] | null = null;
  private timelineRowsRev = 0;
  private timelineMaxNumber: { rows: VisibleChannel[]; max: number } | null = null;
  private timelineMarksRev = 0;
  private timelineHeight = TIMELINE_HEIGHT_FALLBACK;
  private timelineDetailHeight = 0;
  private timelineFrame: number | null = null;
  private timelineDrawnKey = '';
  private timelineDrawnStamp = '';
  private timelineDrawnHost: HTMLElement | null = null;
  private ringRect: Rect | null = null;
  private ringAnimation: Animation | null = null;
  private ringMotion: { from: Rect; to: Rect; scaled: boolean } | null = null;
  // Pixels of edge scroll not yet taken as a step; below zero, a run that
  // takes its first step at once.
  private edgeCarry = -1;
  // The details' height held while an edge scroll runs, so the rows and the
  // edge under the pointer stay put; null otherwise.
  private detailFrozen: number | null = null;
  private readonly edgeScroller: EdgeScroller = {
    edgeAt: (x, y, atEnd) => this.timelineEdgeAt(x, y, atEnd),
    scroll: (axis, direction, _px, ramp, ms) => this.edgeScrollTimeline(axis, direction, ramp, ms),
    start: () => {
      this.edgeCarry = -1;
      this.freezeDetail();
    },
    stop: () => this.releaseDetail(),
  };
  private nowPillBox: { key: string; left: number; width: number } | null = null;
  private timelineStyleKey = '';
  private wheelPointer: { x: number; y: number } | null = null;
  private edgeTzRev = -1;
  private timelineTick: ReturnType<typeof setTimeout> | null = null;
  private lastWheelAt = 0;
  private archiveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly host: GuideHost) {
    this.container = host.container;
    this.state = host.state;
    this.timeline = new GuideTimeline(this.timelineSource());
    this.timelineView = new TimelineView(this.timeline, this.container, {
      revision: () => `${this.timeline.rowsKey()}|${EpgService.guideRevision}|${EpgService.mappingRevision}`,
      source: index => this.timelineRows()[index].channel.logo,
      fallback: (index, failed) => EpgService.getChannelIcon(this.timelineRows()[index].channel, failed),
    });
    this.timelineView.setTitles({
      revision: () => ProgramTranslation.revision,
      title: (row, programme) => programView(liveSource(this.timelineRows()[row]?.channel), programme).title,
    });
    // The Reminder Manager or a fired alert may drop a bell the timeline shows.
    ReminderService.onChange(() => this.refreshTimelineMarks());
    // A parental lock or unlock changes the rows' lock badges.
    ParentalControlService.subscribe(() => {
      this.timelineMarksRev++;
      this.refreshTimelineMarks();
    });
  }

  private get active(): boolean { return this.host.layout() === 'timeline'; }

  // What only the Timeline listens for; Guide passes on clicks and hovers.
  bindEvents(): void {
    // The timeline is one hover target, so it hit-tests every move.
    this.container.addEventListener('nav:pointermove', (e: Event) => {
      if (!this.active || !(e.target as HTMLElement).classList?.contains('epg-tl-surface')) return;
      const { clientX, clientY } = (e as CustomEvent<{ clientX: number; clientY: number }>).detail;
      this.hoverTimeline(clientX, clientY);
    });

    // Over the timeline the wheel steps one row instead of paging as
    // Channel Up/Down; the group menu scrolls natively. Over rows taller
    // than the view, the wheel scrolls them under the pointer instead, as
    // the schedule's list scrolls, so the focus stays under the pointer.
    this.container.addEventListener('nav:wheel', (e: Event) => {
      const target = e.target as HTMLElement;
      // The rows and their details only; the toolbar above keeps the wheel as in the schedule layout.
      if (!this.active || !target.closest?.('.epg-tl, .epg-tl-detail:not(.epg-tl-info)')) return;
      e.preventDefault();
      const { deltaY, clientX, clientY } = (e as CustomEvent<{ deltaY?: number; clientX?: number; clientY?: number }>).detail ?? {};
      const owner = Focus.owner();
      if (!deltaY || this.state.groupOpen || this.host.promptVisible()
          || (owner && owner !== this.host.focusScope() && owner.modal)) return;
      const now = performance.now();
      if (now - this.lastWheelAt < WHEEL_STEP_MS) return;
      this.lastWheelAt = now;
      const point = typeof clientX === 'number' && typeof clientY === 'number'
        ? { x: clientX, y: clientY } : Focus.pointerPosition();
      if (InputMode.current !== 'keys' && point && this.timeline.rowsOverflow() && this.overTimelineRows(point)) {
        this.wheelPointer = null;
        if (this.timeline.edgeStep('y', deltaY > 0 ? 1 : -1)) this.followPointerAfterScroll(point, true);
        return;
      }
      const animate = document.documentElement.getAttribute('data-animation') === 'full';
      if (this.timeline.move(deltaY > 0 ? 'down' : 'up', animate) !== 'moved') return;
      this.wheelPointer = Focus.pointerPosition();
      this.state.focusCol = 'timeline';
      this.afterTimelineMove();
      this.host.paint(InputMode.current === 'keys' ? 'key' : 'pointer');
    });
  }

  click(event: MouseEvent, target: HTMLElement): boolean {
    if (!target.classList.contains('epg-tl-surface')) return false;
    if (this.state.groupOpen) {
      this.state.groupOpen = false;
      this.host.render();
      return true;
    }
    this.clickTimeline(event.clientX, event.clientY);
    return true;
  }

  hover(target: HTMLElement): void {
    if (!target.classList.contains('epg-tl-surface')) return;
    const point = Focus.pointerPosition();
    if (point) this.hoverTimeline(point.x, point.y);
  }

  // The schedule may have held its pane when the layout changed.
  beforeKey(): void {
    if (this.host.releasePane()) this.host.render();
  }

  afterKey(): void { /* each move refreshes the details itself */ }

  key(): string | null {
    return this.timelineRows().length ? 'tl' : null;
  }

  resolve(key: string): HTMLElement | null {
    return key === 'tl' ? this.container.querySelector<HTMLElement>('.epg-tl-focus') : null;
  }

  // The focused cell is scrolled by the timeline itself.
  reveal(key: string): boolean | null {
    return key === 'tl' ? null : false;
  }

  focusedProgramme(): Programme | undefined {
    return this.timeline.focusedProgramme() ?? undefined;
  }

  ringProgramme(): RingProgramme | null {
    if (this.state.focusCol !== 'timeline') return null;
    return { channel: this.timelineRows()[this.timeline.row]?.channel, programme: this.timeline.focusedProgramme() };
  }

  takesTranslateKey(): boolean {
    return this.state.focusCol === 'timeline';
  }

  updateHints(): void {
    this.refreshTimelineDetail();
  }

  paintPreview(): void {
    const host = this.container.querySelector<HTMLElement>('.epg-preview-host');
    if (host) morph(host, this.previewMarkup());
  }

  playingChanged(): void {
    this.refreshTimelineDetail();
    // The rows mark the channel that plays.
    this.requestTimelineFrame();
  }

  // Says over the picture what the schedule says around it.
  private previewMarkup(): Safe {
    const { playing } = this.state;
    if (!playing) {
      const ok = this.idleOkLabel();
      return guidePreviewSlot(false, ok ? guidePreviewIdle(okHint(ok)) : guidePreviewIdle());
    }
    const { program } = previewPrograms(playing);
    return guidePreviewSlot(true, html`
      ${livePreviewOverlay(playing, false)}
      <div class="epg-preview-caption" data-key="caption">
        <div class="epg-preview-channel">${playing.channel.name}</div>
        ${program ? html`<div class="epg-preview-program">${
          programView(liveSource(playing.channel), program).title}</div>` : ''}
        ${playing.catchup ? replayPreview(playing.catchup) : ''}
      </div>`);
  }

  // What OK plays in the empty window; null where OK does something else.
  private idleOkLabel(): string | null {
    if (this.state.focusCol !== 'timeline' || this.host.searchInputFocused()) return null;
    const channel = this.timelineRows()[this.timeline.row]?.channel;
    if (!channel) return null;
    const p = this.timeline.focusedProgramme();
    if (!p) return t('epg.watchLive');
    const now = Date.now();
    return p.start.getTime() <= now && now < p.stop.getTime() ? this.host.programmeOkLabel(channel, p) : null;
  }

  // The focused program beside the window, in place of the details under the rows.
  private infoMarkup(channel: Channel, p: Programme | null, keys: boolean): Safe {
    const now = Date.now();
    const start = p?.start.getTime() ?? 0;
    const stop = p?.stop.getTime() ?? 0;
    const live = !!p && start <= now && now < stop;
    // The empty window already says it.
    const ok = !keys || (!this.state.playing && this.idleOkLabel()) ? null
      : p ? this.host.programmeOkLabel(channel, p)
      : t(this.host.isPlaying(channel) ? 'preview.fullScreen' : 'epg.watchLive');
    const translate = keys && this.host.canToggleTranslation()
      ? translateHint('epg-hint-translate', { 'data-epg-translate': '' }) : '';
    const view = p ? programView(liveSource(channel), p) : null;
    const day = p ? formatDayLabel(p.start) : null;
    const initial = channel.name.codePointAt(0);
    return html`
      <div class="epg-info-heading" data-key="heading">
        <div class="epg-info-logo channel-logo-wrap" data-morph-preserve aria-hidden="true"
             data-initial="${initial === undefined ? '' : String.fromCodePoint(initial)}"
             data-logo-src="${channel.logo || ''}"></div>
        <div class="epg-info-names">
          <div class="epg-info-channel">${channel.name}</div>
          <div class="epg-info-title ${view ? '' : 'epg-info-none'}">
            <span class="epg-tl-title-text">${view ? view.title : t('epg.noInfo')}</span>
            ${view ? programTitleLabel(view) : ''}
          </div>
        </div>
      </div>
      ${p && view && day ? html`
        <div class="epg-info-when" data-key="when">
          <span class="epg-info-status">${live ? liveBadge()
            : start > now ? raw(bellIcon(this.host.hasReminder(channel, start)))
            : XtreamArchiveService.isAvailable(channel, start, now, p.catchupId) ? raw(REPLAY_ICON) : ''}</span>
          <span>${formatTime(p.start)} – ${formatTime(p.stop)}</span>
          <span class="epg-info-sub">${live ? minutesLeft(p, new Date(now))
            : html`${day.weekday} ${day.date} · ${formatDuration(stop - start)}`}</span>
        </div>
        ${live ? livePreviewProgress(p, new Date(now)) : ''}
        ${programDescription('epg-tl-desc', view)}` : ''}
      ${this.infoFooter(ok ? okHint(ok) : '', translate)}`;
  }

  private infoFooter(ok: Safe | '', translate: Safe | ''): Safe {
    return html`
      <div class="epg-info-footer" data-key="footer">
        ${ok || translate ? html`<div class="epg-tl-hint" data-key="hint">${ok}${translate}</div>` : ''}
        ${this.host.legend()}
      </div>`;
  }

  translationsChanged(): void {
    this.refreshTimelineDetail();
    this.paintPreview();
    // The cells write their titles again for the new revision.
    this.requestTimelineFrame();
  }

  archiveWindow(): { from: number; to: number } {
    const from = this.timeline.windowStartMs;
    return { from, to: from + this.timeline.spanMs };
  }

  archiveLoaded(): void {
    this.timeline.sync();
    this.refreshTimelineMarks();
    this.scheduleArchiveLoad();
  }

  /** Replay marks or lock badges changed: the cells on screen are written again. */
  marksChanged(): void {
    this.timelineMarksRev++;
  }

  /** The next render opens on the present again. */
  reset(): void {
    this.timelineReady = false;
    this.clearRing();
  }

  releaseRows(): void {
    this.timelineRowsRef = null;
    this.timelineMaxNumber = null;
  }

  leaveView(): void {
    this.detailLogos.cancel();
    this.cancelTimelineFrame();
    this.timelineView.cancelLogos();
    this.timelineDrawnStamp = '';
    ProgramTranslation.release(this.timelineView);
  }

  private timelineRows(): VisibleChannel[] {
    return this.host.visibleChannels();
  }

  private noteTimelineRows(): void {
    const rows = this.timelineRows();
    if (rows !== this.timelineRowsRef) {
      this.timelineRowsRef = rows;
      this.timelineRowsRev++;
    }
  }

  private timelineSource(): TimelineSource {
    return {
      rowCount: () => this.timelineRows().length,
      row: (index) => {
        const item = this.timelineRows()[index];
        return { number: item.globalIndex + 1, name: item.channel.name, lock: channelLockState(item.channel), playing: this.host.isPlaying(item.channel) };
      },
      programmes: (index, from, to) => {
        const item = this.timelineRows()[index];
        const epgId = item ? EpgService.findChannelId(item.channel, true) : null;
        return epgId ? EpgService.getProgrammesIntersectingRange(epgId, from, to) : [];
      },
      revision: () => {
        this.noteTimelineRows();
        return `${this.timelineRowsRev}|${this.timelineMarksRev}|${ReminderService.revision}|${EpgService.guideRevision}`
          + `|${EpgService.mappingRevision}|${Math.floor(Date.now() / 60000)}`;
      },
      rowsKey: () => {
        this.noteTimelineRows();
        return String(this.timelineRowsRev);
      },
      maxNumber: () => {
        const rows = this.timelineRows();
        if (this.timelineMaxNumber?.rows !== rows) {
          let max = 0;
          for (const item of rows) max = Math.max(max, item.globalIndex + 1);
          this.timelineMaxNumber = { rows, max };
        }
        return this.timelineMaxNumber.max;
      },
      bounds: () => this.host.guideRange(),
      marks: (index, programme, now) => {
        const channel = this.timelineRows()[index]?.channel;
        const start = programme.start.getTime();
        if (!channel) return { reminder: false, replay: false };
        return {
          reminder: start > now && this.host.hasReminder(channel, start),
          playing: this.host.isReplaying(channel, programme),
          replay: programme.stop.getTime() <= now
            && XtreamArchiveService.isAvailable(channel, start, now, programme.catchupId),
        };
      },
    };
  }

  private cancelTimelineFrame(): void {
    if (this.timelineFrame !== null) {
      cancelAnimationFrame(this.timelineFrame);
      this.timelineFrame = null;
    }
  }

  // The schedule layout drops the timeline's nodes; holding them would keep them alive.
  release(): void {
    this.detailLogos.cancel();
    this.cancelArchiveLoad();
    this.cancelTimelineFrame();
    if (this.timelineTick !== null) {
      clearTimeout(this.timelineTick);
      this.timelineTick = null;
    }
    this.timelineDrawnHost = null;
    this.timelineDrawnStamp = '';
    this.detailFrozen = null;
    this.clearRing();
    this.timelineView.detach();
    ProgramTranslation.release(this.timelineView);
  }

  // Reading the computed style is costly; redo it only when the text size,
  // the locale, or the theme (which may set the font, even under one id) changes.
  private applyTimelineStyle(): void {
    const root = document.documentElement.dataset;
    const key = `${root.textSize ?? ''}|${getLocale()}|${root.theme ?? ''}|${themeRevision()}|${this.state.previewShown}`;
    if (key === this.timelineStyleKey) return;
    this.timelineStyleKey = key;
    const scale = getComputedStyle(document.documentElement).getPropertyValue('--font-scale').trim();
    this.timeline.setFontScale(parseFloat(scale) || 1);
    this.timelineView.setStyle({
      fontFamily: getComputedStyle(this.container).fontFamily || 'sans-serif',
      emptyLabel: t('epg.noInfo'),
      preview: this.state.previewShown,
    });
  }

  render(frame: GuideFrame): void {
    if (this.state.focusCol === 'channels' || this.state.focusCol === 'dates' || this.state.focusCol === 'programmes') {
      this.state.focusCol = 'timeline';
    }
    const rows = this.timelineRows();
    // An empty timeline has no ring; the group filter keeps the keys unless
    // a running search will fill it.
    if (!rows.length && this.state.focusCol === 'timeline' && !this.state.channelSearchPending) {
      this.state.focusCol = 'filters';
      this.state.filterFocus = 'group';
    }
    this.applyTimelineStyle();
    this.timeline.setHeight(this.timelineViewHeight());
    const rowIndex = rows.findIndex(item => item.globalIndex === this.state.selectedChannelIdx);
    if (!this.timelineReady) {
      this.timeline.reset(Date.now());
      this.timeline.setRow(Math.max(0, rowIndex));
      this.timelineReady = true;
    } else if (rowIndex >= 0 && rowIndex !== this.timeline.row) {
      this.timeline.setRow(rowIndex);
    } else {
      this.timeline.sync();
    }
    const focused = rows[this.timeline.row];
    if (focused) this.state.selectedChannelIdx = focused.globalIndex;
    else if (!this.state.channelSearchPending) this.state.selectedChannelIdx = -1;
    this.scheduleArchiveLoad();

    morph(this.container, html`
      <div class="epg-view epg-view--timeline" data-key="epg-timeline">
        <div class="epg-tl-toolbar ${this.state.previewShown ? 'has-preview' : ''}">
          <div class="epg-tl-controls">
            ${frame.playlistTabs}
            <div class="epg-filter-bar epg-tl-filters">
              ${frame.groupControl}
              ${frame.searchBox}
            </div>
          </div>
          ${this.state.previewShown ? html`
            <div class="epg-tl-detail epg-tl-info" data-key="tl-info">${this.detailMarkup()}</div>
            <div class="epg-preview-host" data-key="preview-host">${this.previewMarkup()}</div>` : this.host.legend()}
        </div>
        <div class="epg-tl">
          <div class="epg-tl-surface" data-key="tl-surface" data-hover-target data-edge-scroll data-morph-preserve></div>
          <div class="epg-tl-focus" data-key="tl" style="${this.focusStyle()}"></div>
          <div class="epg-tl-count" data-key="tl-count" style="height:${this.timeline.rulerHeight}px">
            <span class="epg-channel-pane-count">${tp('channel.count', rows.length)}</span>
          </div>
          <div class="epg-tl-now-slot" data-key="tl-now" style="height:${this.timeline.rulerHeight}px">${this.nowPillMarkup()}</div>
          ${rows.length ? '' : html`<div class="epg-no-channels epg-tl-empty">${
            t(this.state.loadingChannels ? 'app.loadingChannels' : 'channel.empty')
          }</div>`}
        </div>
        ${this.state.previewShown ? '' : html`
          <div class="epg-tl-detail" style="${this.detailFrozen === null ? '' : `height: ${this.detailFrozen}px`}">${
            this.detailMarkup()}</div>`}
      </div>
    `);

    this.loadDetailLogo();
    const height = this.container.querySelector<HTMLElement>('.epg-tl')?.clientHeight ?? 0;
    if (height > 0) this.timelineHeight = height;
    this.coverRulerLabels();
    this.fitTimelineToDetail();
    this.applyTimelineStyle();
    const host = this.timelineHost();
    if (host) setEdgeScroller(host, this.edgeScroller);
    // A new display time zone moves the present page, which may open the left edge.
    if (displayTzRevision() !== this.edgeTzRev) {
      this.edgeTzRev = displayTzRevision();
      recheckEdgeScroll();
    }
    if (host && (host !== this.timelineDrawnHost || this.timelineStamp() !== this.timelineDrawnStamp)) {
      this.drawTimeline();
    } else if (this.timelineTick === null) {
      this.scheduleTimelineTick(Date.now());
    }
    frame.syncGroupList();
    this.host.syncFocus();
  }

  private timelineViewHeight(): number {
    return Math.max(0, this.timelineHeight - this.timelineDetailHeight);
  }

  // The details cover the rows' foot; the rows keep their box.
  private fitTimelineToDetail(): void {
    const detail = this.container.querySelector<HTMLElement>('.epg-tl-detail');
    // Beside the window they cover no rows.
    this.timelineDetailHeight = this.state.previewShown ? 0 : detail?.offsetHeight ?? 0;
    this.timeline.setHeight(this.timelineViewHeight());
    this.placeTimelineFocus();
  }

  private paintDetail(detail: HTMLElement): void {
    morph(detail, this.detailMarkup());
    this.loadDetailLogo();
    // An empty window says what OK does on the focused program.
    if (!this.state.playing) this.paintPreview();
  }

  private loadDetailLogo(): void {
    if (!this.state.previewShown || !inShownView(this.container)) return;
    const slot = this.container.querySelector<HTMLElement>('.epg-info-logo');
    const row = this.timeline.row;
    let icon: string | undefined;
    this.detailLogos.load(slot ? [slot] : [], row, (_, failed) => {
      // A deferred load asks again when scrolling settles.
      if (icon !== undefined && !failed.has(icon)) return icon;
      const channel = this.timelineRows()[row]?.channel;
      icon = channel ? EpgService.getChannelIcon(channel, failed) : '';
      return icon;
    });
  }

  private refreshTimelineDetail(): void {
    const detail = this.container.querySelector<HTMLElement>('.epg-tl-detail');
    if (!detail) return;
    this.paintDetail(detail);
    const before = this.timeline.paintKey();
    this.fitTimelineToDetail();
    if (this.timeline.paintKey() !== before) this.requestTimelineFrame();
  }

  private timelineHost(): HTMLElement | null {
    return this.container.querySelector<HTMLElement>('.epg-tl-surface');
  }

  private focusStyle(): string {
    const rect = this.roundedFocusRect();
    if (!rect) return 'display: none';
    return `transform: translate(${rect.x}px, ${rect.y}px); width: ${rect.w}px; height: ${rect.h}px`;
  }

  // With full animation the ring slides from where it shows to its new place,
  // as a transform alone: animating width and height would lay out and
  // repaint its glow every frame. It starts at its old size only when that is
  // within half to twice the new one; a larger scale would smear the border
  // and glow, so the size then changes at once.
  private placeTimelineFocus(): void {
    const ring = this.container.querySelector<HTMLElement>('.epg-tl-focus');
    if (!ring) return;
    const to = this.roundedFocusRect();
    if (sameRect(to, this.ringRect)) {
      this.writeRing(ring);
      return;
    }
    const from = this.ringVisualRect();
    this.writeRing(ring);
    this.ringRect = to;
    this.ringAnimation?.cancel();
    this.ringAnimation = null;
    this.ringMotion = null;
    if (!from || !to || !inShownView(this.container) || typeof ring.animate !== 'function'
        || document.documentElement.getAttribute('data-animation') !== 'full') return;
    const sx = from.w / to.w;
    const sy = from.h / to.h;
    const scaled = sx >= 0.5 && sx <= 2 && sy >= 0.5 && sy <= 2;
    this.ringMotion = { from, to, scaled };
    this.ringAnimation = ring.animate([
      { transform: `translate(${from.x}px, ${from.y}px)${scaled ? ` scale(${sx}, ${sy})` : ''}` },
      { transform: `translate(${to.x}px, ${to.y}px)` },
    ], { duration: RING_MS, easing: 'ease-out' });
  }

  private writeRing(ring: HTMLElement): void {
    const style = this.focusStyle();
    if (ring.getAttribute('style') !== style) ring.setAttribute('style', style);
  }

  // Where the ring shows now: on a fast repeat, part way through its slide.
  private ringVisualRect(): Rect | null {
    const motion = this.ringMotion;
    const at = this.ringAnimation?.currentTime;
    if (!motion || typeof at !== 'number' || at >= RING_MS) return this.ringRect;
    const e = easeOut(Math.max(0, at) / RING_MS);
    const mix = (a: number, b: number) => a + (b - a) * e;
    const { from, to } = motion;
    return {
      x: mix(from.x, to.x),
      y: mix(from.y, to.y),
      w: motion.scaled ? mix(from.w, to.w) : to.w,
      h: motion.scaled ? mix(from.h, to.h) : to.h,
    };
  }

  private clearRing(): void {
    this.ringAnimation?.cancel();
    this.ringAnimation = null;
    this.ringMotion = null;
    this.ringRect = null;
  }

  private roundedFocusRect(): Rect | null {
    const rect = this.timeline.focusRect();
    if (!rect) return null;
    return { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) };
  }

  // The focused programme's time over the channel column, its title, OK
  // hint, and description over the cells. A row without one says so on the
  // right and leaves the left empty, as it has no time to show.
  private detailMarkup(): Safe {
    const item = this.timelineRows()[this.timeline.row];
    // While the search box has the caret, OK leaves it rather than acting here.
    const keys = this.state.focusCol === 'timeline' && !this.host.searchInputFocused();
    const p = this.timeline.focusedProgramme();
    // The details show the ring's cell, which the cells on screen already translate.
    if (this.state.previewShown) return item ? this.infoMarkup(item.channel, p, keys) : this.infoFooter('', '');
    if (!item) return html``;
    const when = (content: Safe | string) => html`
      <div class="epg-tl-when">${content}</div>`;
    if (!p) {
      return html`
        ${when('')}
        <div class="epg-tl-what">
          <div class="epg-tl-title">
            <span class="epg-tl-title-text epg-tl-no-info">${t('epg.noInfo')}</span>
            ${keys ? html`<span class="epg-tl-hint">${okHint(t('epg.watchLive'))}${
              this.host.canToggleTranslation() ? translateHint('epg-hint-translate', { 'data-epg-translate': '' }) : ''}</span>` : ''}
          </div>
        </div>`;
    }
    const now = Date.now();
    const start = p.start.getTime();
    const stop = p.stop.getTime();
    const live = start <= now && now < stop;
    const upcoming = start > now;
    const day = formatDayLabel(p.start);
    const reminder = upcoming && this.host.hasReminder(item.channel, start);
    const replay = stop <= now && XtreamArchiveService.isAvailable(item.channel, start, now, p.catchupId);
    const ok = keys ? this.host.programmeOkLabel(item.channel, p) : null;
    const view = programView(liveSource(item.channel), p);
    const translate = keys && this.host.canToggleTranslation()
      ? translateHint('epg-hint-translate', { 'data-epg-translate': '' }) : '';
    return html`
      ${when(html`
        <div class="epg-tl-range">
          <span>${formatTime(p.start)} – ${formatTime(p.stop)}</span>
          ${replay ? raw(REPLAY_ICON) : ''}
        </div>
        <div class="epg-tl-when-sub">${day.weekday} ${day.date} · ${formatDuration(stop - start)}</div>`)}
      <div class="epg-tl-what">
        <div class="epg-tl-title">
          ${live ? liveBadge() : ''}
          <span class="epg-tl-title-text">${view.title}</span>
          ${programTitleLabel(view)}
          ${upcoming ? raw(bellIcon(reminder)) : ''}
          ${ok || translate ? html`<span class="epg-tl-hint">${ok ? okHint(ok) : ''}${translate}</span>` : ''}
        </div>
        ${programDescription('epg-tl-desc', view)}
      </div>`;
  }

  private timelineStamp(): string {
    return `${this.timelineStyleKey}|${this.timeline.paintKey()}`;
  }

  private drawTimeline(): void {
    this.cancelTimelineFrame();
    const host = this.timelineHost();
    if (!host || !inShownView(host)) return;
    this.timelineDrawnKey = `${this.timeline.row}|${this.timeline.windowStartMs}`;
    const now = Date.now();
    const animating = this.timelineView.draw(host, now, performance.now());
    this.timelineDrawnHost = host;
    this.timelineDrawnStamp = this.timelineStamp();
    if (animating) this.requestTimelineFrame();
    else {
      this.showTimelineTranslations();
      this.scheduleTimelineTick(now);
    }
  }

  // Between clock minutes only a visible cell boundary or the detail's countdown matters.
  private scheduleTimelineTick(now: number): void {
    if (this.timelineTick !== null) clearTimeout(this.timelineTick);
    const minute = 60000 - now % 60000;
    let delay = minute;
    if (this.state.previewShown && inShownView(this.container)) {
      const [first, last] = this.timelineView.visibleRows();
      for (let i = first; i <= last; i++) {
        for (const cell of this.timeline.cellsOf(i)) {
          if (cell.start > now) delay = Math.min(delay, cell.start - now);
          if (cell.stop > now) delay = Math.min(delay, cell.stop - now);
        }
      }
      const p = this.focusedProgramme();
      if (p && p.stop.getTime() > now) {
        // Overlapping cells are clipped, but OK follows the original airtime.
        const start = p.start.getTime() - now;
        const detailDelay = start > 0 ? start : (p.stop.getTime() - now) % 60000 || 60000;
        if (detailDelay < delay) {
          this.timelineTick = setTimeout(() => {
            this.timelineTick = null;
            if (inShownView(this.container)) this.refreshTimelineDetail();
            this.scheduleTimelineTick(Date.now());
          }, detailDelay);
          return;
        }
      }
    }
    this.timelineTick = setTimeout(() => {
      if (delay < minute) this.marksChanged();
      this.tickTimeline();
    }, delay + 50);
  }

  private requestTimelineFrame(): void {
    if (this.timelineFrame !== null) return;
    this.timelineFrame = requestAnimationFrame(() => {
      this.timelineFrame = null;
      this.drawTimeline();
    });
  }

  // A key or the pointer moved the timeline's focus: shift the ring and
  // refresh the details and the rows. The rows are written before the
  // details' height is read, so one layout serves both and the frame itself
  // lays nothing out.
  private afterTimelineMove(): void {
    const item = this.timelineRows()[this.timeline.row];
    this.state.selectedChannelIdx = item ? item.globalIndex : -1;
    // The ring's new box goes in with the rows, so the details' height read
    // below lays out both; its slide starts once that height is settled.
    const ring = this.container.querySelector<HTMLElement>('.epg-tl-focus');
    if (ring) this.writeRing(ring);
    this.placeNowPill();
    const detail = this.container.querySelector<HTMLElement>('.epg-tl-detail');
    if (detail) this.paintDetail(detail);
    const key = `${this.timeline.row}|${this.timeline.windowStartMs}`;
    if (key !== this.timelineDrawnKey || this.timeline.isAnimating()) this.drawTimeline();
    else if (this.state.previewShown) this.scheduleTimelineTick(Date.now());
    const before = this.timeline.paintKey();
    this.fitTimelineToDetail();
    if (this.timeline.paintKey() !== before) this.requestTimelineFrame();
    this.scheduleArchiveLoad();
  }

  // A held D-pad must not ask the server about every channel it passes.
  private scheduleArchiveLoad(): void {
    if (this.archiveTimer !== null) clearTimeout(this.archiveTimer);
    this.archiveTimer = setTimeout(() => {
      this.archiveTimer = null;
      if (!this.active || !inShownView(this.container)) return;
      this.host.loadArchiveAvailability(this.timelineRows()[this.timeline.row]?.channel);
    }, PANE_SETTLE_MS);
  }

  cancelArchiveLoad(): void {
    if (this.archiveTimer === null) return;
    clearTimeout(this.archiveTimer);
    this.archiveTimer = null;
  }

  private refreshTimelineMarks(): void {
    if (!this.active || !inShownView(this.container) || !this.timelineHost()) return;
    this.requestTimelineFrame();
    this.placeNowPill();
    this.refreshTimelineDetail();
  }

  // Which way the present lies once the page has left it, else null.
  private nowSide(): 'earlier' | 'later' | null {
    const now = Date.now();
    const start = this.timeline.windowStartMs;
    if (now < start) return 'earlier';
    if (now >= start + this.timeline.spanMs) return 'later';
    return null;
  }

  // Shown on the ruler, at the edge toward the present, while the page is away
  // from it; Red does the same.
  private nowPillMarkup(): Safe {
    const side = this.nowSide();
    return side ? this.nowPill(side) : html``;
  }

  // The way back to the present; its arrow points toward it.
  private nowPill(side: 'earlier' | 'later'): Safe {
    return html`
      <button type="button" class="epg-now-pill is-${side}" data-epg-now data-self-activate>
        ${side === 'earlier' ? html`<span class="epg-now-arrow">${raw(CHEVRON_LEFT_ICON)}</span>` : ''}
        <span class="edit-key key-red"></span>
        <span>${t('epg.backToNow')}</span>
        ${side === 'later' ? html`<span class="epg-now-arrow">${raw(CHEVRON_RIGHT_ICON)}</span>` : ''}
      </button>`;
  }

  private placeNowPill(): void {
    const slot = this.container.querySelector<HTMLElement>('.epg-tl-now-slot');
    if (!slot) return;
    morph(slot, this.nowPillMarkup());
    this.coverRulerLabels();
  }

  // The ruler hides the times under the pill. Its box is read only when its
  // side, the text size, or the language changes.
  private coverRulerLabels(): void {
    const pill = this.container.querySelector<HTMLElement>('.epg-tl-now-slot .epg-now-pill');
    let cover: [number, number] | null = null;
    if (pill) {
      const key = `${pill.className}|${this.timelineStyleKey}`;
      if (this.nowPillBox?.key !== key) this.nowPillBox = { key, left: pill.offsetLeft, width: pill.offsetWidth };
      cover = [this.nowPillBox.left, this.nowPillBox.left + this.nowPillBox.width];
    }
    if (this.timelineView.setCover(cover)) this.requestTimelineFrame();
  }

  // While hidden the tick keeps re-arming, so a Guide shown again without a
  // render (as on leaving Search) still moves its now line.
  private tickTimeline(): void {
    this.timelineTick = null;
    if (!this.active) return;
    if (!inShownView(this.container) || !this.timelineHost()) {
      this.scheduleTimelineTick(Date.now());
      return;
    }
    this.timeline.followClock();
    this.scheduleArchiveLoad();
    this.requestTimelineFrame();
    this.placeNowPill();
    this.refreshTimelineDetail();
    // A page left behind by the clock may open its left edge under a resting pointer.
    recheckEdgeScroll();
  }

  private timelinePointerBlocked(): boolean {
    const owner = Focus.owner();
    return this.state.groupOpen || this.host.promptVisible() || (!!owner && owner !== this.host.focusScope() && owner.modal);
  }

  private pointTimeline(clientX: number, clientY: number): PointResult {
    if (this.timelinePointerBlocked()) return null;
    const host = this.timelineHost();
    if (!host) return null;
    const r = host.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const result = this.timeline.pointAt(
      (clientX - r.left) * (this.timeline.width / r.width),
      (clientY - r.top) * (this.timelineHeight / r.height),
    );
    if (result === null || (result === 'same' && this.state.focusCol === 'timeline')) return result;
    this.state.focusCol = 'timeline';
    this.afterTimelineMove();
    this.host.paint('pointer');
    return result;
  }

  // The pointer resting by an edge of the rows scrolls them a row at a step;
  // by the cells' left or right edge, it pages a half hour at a step. The
  // ruler and Back to now are no edge.
  private timelineEdgeAt(x: number, y: number, atEnd: boolean): { axis: EdgeAxis; direction: number } | null {
    if (!this.active || !inShownView(this.container) || this.timelinePointerBlocked()) return null;
    const host = this.timelineHost();
    const r = host?.getBoundingClientRect();
    if (!r || !r.width || !r.height) return null;
    const tl = this.timeline;
    const px = (x - r.left) * (tl.width / r.width);
    const py = (y - r.top) * (this.timelineHeight / r.height);
    const top = tl.rulerHeight;
    const bottom = tl.viewHeight;
    if (py < top || py >= bottom || px < 0 || px >= tl.cellsRight) return null;
    const zone = CONFIG.NAVIGATION.EDGE_SCROLL_ZONE_PX;
    // Half a row, so most of the first and last rows stay free to point at.
    const rowZone = Math.min(zone, tl.rowHeight / 2);
    let edge: { axis: EdgeAxis; direction: number } | null = null;
    if (px >= tl.cellsRight - zone) edge = { axis: 'x', direction: 1 };
    else if (py < top + rowZone) edge = { axis: 'y', direction: -1 };
    else if (py >= bottom - rowZone) edge = { axis: 'y', direction: 1 };
    else if (px >= tl.cellsLeft && px < tl.cellsLeft + zone) edge = { axis: 'x', direction: -1 };
    if (!edge || atEnd || tl.canEdgeStep(edge.axis, edge.direction)) return edge;
    return null;
  }

  // Steps at the timeline's own rate, eased from its slowest to its fastest
  // with the run, the first step once the dwell is over. A row step focuses
  // the row under the pointer, so the focus never scrolls out of view; the
  // ring then follows the pointer as on a hover.
  private edgeScrollTimeline(axis: EdgeAxis, direction: number, ramp: number, ms: number): EdgeStep {
    const tl = this.timeline;
    if (!tl.canEdgeStep(axis, direction)) return 'end';
    const N = CONFIG.NAVIGATION;
    const rate = N.TIMELINE_EDGE_MIN_STEPS_PER_SECOND
      + (N.TIMELINE_EDGE_MAX_STEPS_PER_SECOND - N.TIMELINE_EDGE_MIN_STEPS_PER_SECOND) * ramp;
    this.edgeCarry = (this.edgeCarry < 0 ? 1 : this.edgeCarry) + rate * ms / 1000;
    if (this.edgeCarry < 1) return 'still';
    while (this.edgeCarry >= 1 && tl.edgeStep(axis, direction)) this.edgeCarry -= 1;
    this.edgeCarry = Math.min(this.edgeCarry, 1);
    this.followPointerAfterScroll(Focus.pointerPosition(), axis === 'y');
    return 'moved';
  }

  // The rows or the page moved under a resting pointer: focus what is now under it.
  private followPointerAfterScroll(point: { x: number; y: number } | null, rows: boolean): void {
    const host = this.timelineHost();
    let rowMoved = false;
    if (rows && point && host) {
      const r = host.getBoundingClientRect();
      if (r.height) rowMoved = this.timeline.focusRowAt((point.y - r.top) * (this.timelineHeight / r.height));
    }
    const hit = point ? this.pointTimeline(point.x, point.y) : null;
    if (hit !== 'changed') {
      if (rowMoved) this.state.focusCol = 'timeline';
      this.afterTimelineMove();
      if (rowMoved) this.host.paint('pointer');
    }
    if (this.timelineStamp() !== this.timelineDrawnStamp) this.drawTimeline();
  }

  // Whether the point lies over the rows, below the ruler.
  private overTimelineRows(point: { x: number; y: number }): boolean {
    const r = this.timelineHost()?.getBoundingClientRect();
    if (!r || !r.width || !r.height) return false;
    const tl = this.timeline;
    const px = (point.x - r.left) * (tl.width / r.width);
    const py = (point.y - r.top) * (this.timelineHeight / r.height);
    return px >= 0 && px < tl.cellsRight && py >= tl.rulerHeight && py < tl.viewHeight;
  }

  private freezeDetail(): void {
    const detail = this.container.querySelector<HTMLElement>('.epg-tl-detail');
    if (!detail || this.state.previewShown || this.detailFrozen !== null) return;
    this.detailFrozen = detail.offsetHeight;
    detail.style.height = `${this.detailFrozen}px`;
  }

  // Lets the details fit their program again, scrolling the rows only if
  // they then cover the focused one.
  private releaseDetail(): void {
    if (this.detailFrozen === null) return;
    this.detailFrozen = null;
    const detail = this.container.querySelector<HTMLElement>('.epg-tl-detail');
    if (!detail) return;
    detail.style.height = '';
    const before = this.timeline.paintKey();
    this.fitTimelineToDetail();
    if (this.timeline.paintKey() !== before) this.requestTimelineFrame();
  }

  // A click on the channel column, or on a row with no guide, tunes the channel.
  private clickTimeline(clientX: number, clientY: number): void {
    // A press of the wheel that just moved the ring acts on the ring, not on
    // the row the wheel left under the pointer.
    const from = this.wheelPointer;
    if (from && this.state.focusCol === 'timeline' && !this.timelinePointerBlocked()
        && Math.abs(clientX - from.x) <= WHEEL_POINTER_SLOP && Math.abs(clientY - from.y) <= WHEEL_POINTER_SLOP) {
      if (this.timeline.focusedProgramme()) void this.host.activateFocusedProgramme();
      else this.host.playChannelLive();
      return;
    }
    this.wheelPointer = null;
    if (this.pointTimeline(clientX, clientY) === null) return;
    const r = this.timelineHost()!.getBoundingClientRect();
    const x = (clientX - r.left) * (this.timeline.width / r.width);
    if (x >= this.timeline.cellsLeft && this.timeline.focusedProgramme()) void this.host.activateFocusedProgramme();
    else this.host.playChannelLive();
  }

  // After the wheel moved the focus, a resting pointer's jitter must not
  // take it back; only a real move hit-tests again.
  private hoverTimeline(clientX: number, clientY: number): void {
    const from = this.wheelPointer;
    if (from) {
      if (Math.abs(clientX - from.x) <= WHEEL_POINTER_SLOP && Math.abs(clientY - from.y) <= WHEEL_POINTER_SLOP) return;
      this.wheelPointer = null;
    }
    this.pointTimeline(clientX, clientY);
  }

  act(action: Action): void {
    // Wherever the keys rest, Red leaves the search box for the present.
    if (action === 'red') {
      this.timeline.move('now', false);
      if (this.timelineRows().length) this.state.focusCol = 'timeline';
      this.host.blurSearchInput();
      this.host.render();
      return;
    }
    if (this.state.focusCol === 'timeline') {
      if (action === 'select') {
        if (this.timeline.focusedProgramme()) void this.host.activateFocusedProgramme();
        else this.host.playChannelLive();
        return;
      }
      const dir = TIMELINE_MOVES[action];
      if (!dir) return;
      const animate = document.documentElement.getAttribute('data-animation') === 'full';
      const result: MoveResult = this.timeline.move(dir, animate);
      if (result === 'none') return;
      if (result === 'leave-up') {
        // An idle window takes no keys.
        this.state.focusCol = previewPlays(this.state) ? 'preview' : 'filters';
        if (this.state.previewShown && this.state.focusCol === 'filters' && PlaylistService.playlistTabs.length > 1) {
          this.state.focusCol = 'playlists';
          this.state.playlistFocusIdx = PlaylistService.playlistTabs.findIndex(tab => tab.id === this.state.selectedPlaylist) + 1;
        }
        this.state.filterFocus = 'group';
        this.host.render();
        return;
      }
      this.afterTimelineMove();
      return;
    }
    const tabs = PlaylistService.playlistTabs;
    const showTabs = tabs.length > 1;
    const tabIds = ['', ...tabs.map(tab => tab.id)];
    // With a preview the tabs share a row with the filters.
    const inline = this.state.previewShown;
    switch (action) {
      case 'up':
        if (inline && this.state.focusCol === 'legend') {
          this.state.focusCol = 'filters';
          this.state.filterFocus = 'search';
          this.host.render();
        } else if (!inline && this.state.focusCol === 'filters' && showTabs) {
          this.state.playlistFocusIdx = Math.max(0, tabIds.indexOf(this.state.selectedPlaylist));
          this.state.focusCol = 'playlists';
          this.host.render();
        } else {
          this.host.revealTabBar();
        }
        break;
      case 'down':
        if (inline && this.state.focusCol === 'filters' && this.state.filterFocus === 'search') {
          this.state.focusCol = 'legend';
          this.host.render();
        } else if (!inline && this.state.focusCol === 'playlists') {
          this.state.focusCol = 'filters';
          this.state.filterFocus = 'group';
          this.host.render();
        } else if (this.timelineRows().length) {
          this.state.focusCol = 'timeline';
          this.host.render();
        }
        break;
      case 'left':
        if (this.state.focusCol === 'playlists') {
          if (this.state.playlistFocusIdx > 0) this.state.playlistFocusIdx--;
        } else if (this.state.focusCol === 'filters') {
          if (this.state.filterFocus === 'search') this.state.filterFocus = 'group';
          else if (inline && showTabs) {
            this.state.focusCol = 'playlists';
            this.state.playlistFocusIdx = tabIds.length - 1;
          }
        } else if (this.state.focusCol === 'preview') {
          this.state.focusCol = 'legend';
        } else if (this.state.focusCol === 'legend') {
          this.state.focusCol = 'filters';
          this.state.filterFocus = 'search';
        }
        this.host.render();
        break;
      case 'right':
        if (this.state.focusCol === 'playlists') {
          if (this.state.playlistFocusIdx < tabIds.length - 1) this.state.playlistFocusIdx++;
          else if (inline) {
            this.state.focusCol = 'filters';
            this.state.filterFocus = 'group';
          }
        } else if (this.state.focusCol === 'filters') {
          if (this.state.filterFocus === 'group') this.state.filterFocus = 'search';
          else this.state.focusCol = previewPlays(this.state) ? 'preview' : 'legend';
        } else if (this.state.focusCol === 'legend' && previewPlays(this.state)) {
          this.state.focusCol = 'preview';
        }
        this.host.render();
        break;
      case 'select':
        if (this.state.focusCol === 'playlists') {
          this.host.selectPlaylist(tabIds[this.state.playlistFocusIdx] ?? '');
          this.host.render();
        } else if (this.state.focusCol === 'filters') {
          if (this.state.filterFocus === 'search') this.host.openSearchInput();
          else this.host.openGroupMenu();
        } else if (this.state.focusCol === 'legend') {
          this.host.manageReminders();
        } else if (this.state.focusCol === 'preview') {
          this.host.expandPreview();
        }
        break;
    }
  }

  // The cells on screen once a scroll or page turn has come to rest; the
  // cells take their titles from the translations as they come.
  private showTimelineTranslations(): void {
    if (!inShownView(this.container)) {
      ProgramTranslation.release(this.timelineView);
      return;
    }
    if (!ProgramTranslation.active) return;
    const rows = this.timelineRows();
    const [first, last] = this.timelineView.visibleRows();
    const items: TranslationItem[] = [];
    for (let i = first; i <= last; i++) {
      const source = liveSource(rows[i]?.channel);
      for (const cell of this.timeline.cellsOf(i)) items.push({ source, text: cell.programme });
    }
    ProgramTranslation.show(this.timelineView, items);
  }
}
