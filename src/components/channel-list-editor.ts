import type { Action, Channel, ChannelGroupId } from '../types';
import type { SpatialNav } from '../navigation/spatial-nav';
import { focusWithoutScroll, html, raw, type Safe } from '../utils/dom';
import { alternateChannelKeys, channelKey, groupDisplayLabel } from '../utils/channel';
import { toggleChannelFavorite } from '../services/channel-favorites';
import { PlaylistService } from '../services/playlist-service';
import { ChannelCustomizationService, groupKeyOf } from '../services/channel-customization';
import { StorageService } from '../services/storage-service';
import { EpgService } from '../services/epg-service';
import type {
  EpgMappingCandidate,
  EpgMappingSearchEntry,
} from '../services/epg-service';
import { CHECK_ICON, CLOCK_ICON, GUIDE_ICON, SEARCH_ICON, TIDY_ICON } from './icons';
import { backKey, doneHint, keyHint, okHint } from './key-hints';
import { showToast } from './toast';
import { t } from '../i18n';
import { CONFIG } from '../config';
import { VirtualList } from '../utils/virtual-list';
import { formatEpgOffset } from '../utils/epg-offset';
import { WorkerMappingSearch } from '../workers/mapping-search-client';
import { isIndexRetryPending } from '../workers/index-retry';
import { createLogger } from '../utils/logger';
import { Focus } from '../navigation/focus-scope';
import type { ScopeMode } from '../navigation/scope-ids';
import { LlmError } from '../services/llm/client';
import { LlmService } from '../services/llm/llm-service';
import { EPG_MATCH_CANDIDATES, EPG_MATCH_FEATURE, suggestGuideMatches } from '../services/epg-ai-match';
import { ChannelTidyFlow } from './channel-tidy-flow';

const log = createLogger('ChannelEditor');

// The similar names listed when no guide channel contains the search.
const EPG_SIMILAR_LIMIT = 50;
// Room above the first similar name for the "Similar names" caption.
const EPG_CAPTION_HEIGHT = 40;

type PickerCandidate = EpgMappingCandidate & { ai?: boolean };

type EditTarget = { kind: 'channel'; key: string } | { kind: 'group'; key: string };
type DragCandidate = { target: EditTarget; x: number; y: number };

interface ChannelListEditorOptions {
  render: () => void;
  stepChannelList: (action: 'up' | 'down' | 'channel_up' | 'channel_down') => boolean;
  onEnterManagement: () => void;
  onChannelsChanged: () => void;
  onEpgMappingChanged: () => void;
  onEpgOffsetChanged: () => void;
  getCurrentGroup: () => ChannelGroupId;
  getCurrentPlaylist: () => string;
  setLocation: (group: ChannelGroupId, playlist: string) => void;
  // A row's place in its list, whether or not it is rendered; -1 if absent.
  rowPosition: (key: string) => number;
  // Edit mode behind the parental guard; never call enterEditMode directly.
  requestEditMode: (group: ChannelGroupId) => void;
  // The list's scope owns the keys: no prompt or menu is up over it.
  ownsKeys: () => boolean;
}

const EPG_OPTION_HEIGHT = 72;
const EPG_VIEWPORT_HEIGHT = 420;
const EPG_OVERSCAN = 3;
// A Magic Remote OK wobbles the pointer a few pixels; only a longer move drags.
const DRAG_START_DISTANCE = 8;

// An ellipsized label hides some of its text. scrollWidth and clientWidth
// round a fractional text width apart by a pixel, so the text's own width is
// measured against the label's box.
function labelCut(label: HTMLElement): boolean {
  if (label.scrollWidth <= label.clientWidth) return false;
  const range = document.createRange();
  range.selectNodeContents(label);
  if (typeof range.getBoundingClientRect !== 'function') return label.scrollWidth > label.clientWidth + 1;
  const style = getComputedStyle(label);
  const box = label.getBoundingClientRect().width
    - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
  return range.getBoundingClientRect().width > box + 0.5;
}

export class ChannelListEditor {
  private favoriteSelection: Set<string> | null = null;
  private editing = false;
  private grabbed: EditTarget | null = null;
  private renaming: EditTarget | null = null;
  // The row, and its field, can scroll out of the rendered list mid-rename.
  private renameDraft: string | null = null;
  private groupPickerFor: string | null = null;
  private newGroupOpen = false;
  private epgPickerFor: string | null = null;
  private epgPickerChannel: Channel | null = null;
  private epgOffsetFor: string | null = null;
  private epgQuery = '';
  private epgCandidates: PickerCandidate[] = [];
  // The list shows names alike the search because none contains it.
  private epgSimilar = false;
  // The search the picker opened with; AI picks show only under it.
  private epgDefaultQuery = '';
  private epgAiPicks: EpgMappingCandidate[] = [];
  private epgAiAbort: AbortController | null = null;
  private epgSelectedId = '';
  // The row count and caption row the virtualizer's sizes were set for.
  private epgItemShape = '';
  private epgMappingEntries: EpgMappingSearchEntry[] = [];
  private epgCandidateRevision = -1;
  private epgSearchGeneration = 0;
  private epgSearchPending = false;
  private epgSearchResultQuery = '';
  private epgPendingFocusDelta = 0;
  private readonly epgSearch = new WorkerMappingSearch<EpgMappingSearchEntry>(
    'epg-mapping',
  );
  private epgFocusPosition = -1;
  private epgKeyboardVisible = false;
  private readonly epgVirtualizer = new VirtualList({
    overscan: EPG_OVERSCAN,
    fallbackViewportSize: EPG_VIEWPORT_HEIGHT,
  });
  private epgScrollFrame: number | null = null;
  private epgKeyboardFrame: number | null = null;
  private refocus: string | null = null;
  private dragCandidate: DragCandidate | null = null;
  private pointerDragging = false;
  // A row hovered before the pointer moved far enough to drag; the move
  // that follows the hover rechecks it.
  private pendingDragOver: HTMLElement | null = null;
  private readonly onDocumentMouseUp = (): void => this.finishPointerDrag();
  // A click outside the channel list closes the EPG menu and still does its own thing.
  private readonly onDocumentClick = (event: MouseEvent): void => {
    if (this.epgMenuOpen && !(event.target instanceof Node && this.container.contains(event.target))) {
      this.closeEpgMenu();
    }
  };
  private readonly stopPointerFollow: () => void;
  private suppressPointerClick = false;
  private pointerClickReset: ReturnType<typeof setTimeout> | null = null;
  private lastDragPlacement = '';
  private editActionTarget: EditTarget | null = null;
  // When the toolbar's labels overflow its one row, the EPG actions fold into
  // a menu until edit mode is next entered.
  private epgCollapsed = false;
  private epgMenuOpen = false;
  private epgMenuLeft = 0;
  // The caret blurTextInput took, so a field given back keeps the draft's
  // selection instead of selecting it all again.
  private savedCaret: { input: HTMLInputElement; field: string; start: number; end: number } | null = null;
  private readonly tidy = new ChannelTidyFlow({
    channels: () => PlaylistService.getByGroup(
      this.options.getCurrentGroup(),
      this.options.getCurrentPlaylist() || undefined,
    ).filter(channel => !ChannelCustomizationService.isChannelHidden(channel)),
    groupKeys: () => this.editGroupKeys(),
    listLabel: () => this.currentListLabel(),
    playlistName: id => PlaylistService.playlistTabs.find(tab => tab.id === id)?.name ?? '',
    idle: () => this.editing && !this.ownsInput && this.grabbed === null && this.options.ownsKeys(),
    onChanged: () => {
      this.applyEdit();
      this.options.render();
    },
    render: () => this.options.render(),
    refocus: () => {
      this.refocus = 'edit:tidy';
      this.options.render();
    },
  });

  constructor(
    private container: HTMLElement,
    private nav: SpatialNav,
    private options: ChannelListEditorOptions,
  ) {
    this.container.addEventListener('nav:hover', (event: Event) => {
      const target = event.target;
      const active = document.activeElement;
      if (!this.epgPickerFor
          || !(target instanceof HTMLElement)
          || target.dataset.epgPosition === undefined
          || !(active instanceof HTMLInputElement)
          || !active.classList.contains('epg-mapping-search')) return;
      if (this.epgKeyboardVisible) {
        this.updateEpgPointerHover(target);
        event.stopImmediatePropagation();
      } else {
        // Drop the search caret before SpatialNav rings the hovered option.
        active.blur();
      }
    }, true);
    // An open text field or picker keeps every key, so a hover outside it
    // must not light a control behind it.
    this.container.addEventListener('nav:hover', (event: Event) => {
      if (!(event.target instanceof Node)) return;
      let region: HTMLElement | null;
      if (this.renaming || this.newGroupOpen) {
        const input = this.container.querySelector<HTMLElement>('.edit-text-input');
        region = input?.closest<HTMLElement>('.group-picker, [data-focusable]') ?? input;
      } else if (this.groupPickerFor || this.epgPickerFor || this.epgOffsetFor) {
        region = this.container.querySelector<HTMLElement>('.group-picker');
      } else if (this.epgMenuOpen) {
        region = this.container.querySelector<HTMLElement>('.edit-epg-menu');
      } else {
        return;
      }
      if (region?.contains(event.target)) return;
      event.stopImmediatePropagation();
    }, true);
    this.container.addEventListener('mousedown', (event: MouseEvent) => {
      this.onPointerDown(event);
    });
    this.container.addEventListener('nav:unhover', (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLElement && target.classList.contains('pointer-hovered')) {
        this.updateEpgPointerHover(null);
      }
    });
    // The drag follows the rows the pointer hovers, and a release anywhere
    // (even off the list) drops it.
    this.container.addEventListener('nav:hover', (event: Event) => {
      if (event.target instanceof HTMLElement) this.dragOver(event.target);
    });
    document.addEventListener('mouseup', this.onDocumentMouseUp);
    document.addEventListener('click', this.onDocumentClick, true);
    this.stopPointerFollow = Focus.onPointer((x, y) => {
      const el = this.pendingDragOver;
      if (el) this.dragOver(el, { x, y });
    });
    // A click outside the open EPG menu only closes it.
    this.container.addEventListener('click', (event: MouseEvent) => {
      if (!this.epgMenuOpen) return;
      const target = event.target;
      if (target instanceof Element && target.closest('.edit-epg-menu')) return;
      event.stopImmediatePropagation();
      this.closeEpgMenu();
    });
    this.container.addEventListener('click', (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const wrap = target.closest('.epg-mapping-search-wrap');
      const input = wrap?.querySelector<HTMLInputElement>('.epg-mapping-search');
      if (!input) return;
      event.stopImmediatePropagation();
      this.updateEpgPointerHover(null);
      input.focus();
      this.epgFocusPosition = -1;
    });
    this.container.addEventListener('keydown', (event: KeyboardEvent) => {
      if (!(event.target instanceof HTMLInputElement)) return;
      if (event.target.matches('.epg-mapping-search, .edit-text-input')
          && (event.key === 'Escape' || event.keyCode === CONFIG.KEYS.ESC
            || event.keyCode === CONFIG.KEYS.BACK)) {
        event.preventDefault();
        event.stopPropagation();
        this.handleBack();
        return;
      }
      if (event.target.classList.contains('epg-mapping-search')
          && (event.key === 'ArrowDown' || event.keyCode === CONFIG.KEYS.DOWN)) {
        event.preventDefault();
        event.stopPropagation();
        this.moveEpgFocus(1);
        return;
      }
      if (event.key !== 'Enter' && event.keyCode !== CONFIG.KEYS.ENTER) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.target.classList.contains('epg-mapping-search')) {
        this.moveEpgFocus(1);
      } else {
        this.commitTextInput();
      }
    });
    this.container.addEventListener('input', (event: Event) => {
      const input = event.target;
      if (input instanceof HTMLInputElement && this.renaming && !this.newGroupOpen
          && input.classList.contains('edit-text-input')) {
        this.renameDraft = input.value;
        return;
      }
      if (!(input instanceof HTMLInputElement)
          || !input.classList.contains('epg-mapping-search')) return;
      this.epgQuery = input.value;
      const generation = ++this.epgSearchGeneration;
      this.epgSearchPending = true;
      this.epgSearchResultQuery = '';
      this.epgFocusPosition = -1;
      this.epgPendingFocusDelta = 0;
      this.epgVirtualizer.setScrollOffset(0);
      input.dataset.searchPending = 'true';
      input.dataset.searchQuery = '';
      void this.updateEpgCandidates(generation);
    });
    this.container.addEventListener('scroll', (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)
          || !target.classList.contains('epg-mapping-list')) return;
      if (Math.abs(target.scrollTop - this.epgVirtualizer.scrollOffset) < 1) return;
      this.epgVirtualizer.setScrollOffset(target.scrollTop);
      if (this.epgFocusPosition >= 0) {
        const itemCount = this.epgCandidates.length + 1;
        const viewportHeight = target.clientHeight || EPG_VIEWPORT_HEIGHT;
        this.syncEpgItemSizes();
        // Rows whole on screen; the caption makes one row start lower.
        const firstVisible = Math.min(
          itemCount - 1,
          this.firstEpgRowFrom(target.scrollTop),
        );
        const lastVisible = Math.max(
          firstVisible,
          Math.min(
            itemCount - 1,
            this.firstEpgRowFrom(target.scrollTop + viewportHeight - EPG_OPTION_HEIGHT + 1) - 1,
          ),
        );
        this.epgFocusPosition = Math.max(
          firstVisible,
          Math.min(this.epgFocusPosition, lastVisible),
        );
      }
      if (this.epgScrollFrame !== null) return;
      this.epgScrollFrame = requestAnimationFrame(() => {
        this.epgScrollFrame = null;
        this.options.render();
      });
    }, true);
    document.addEventListener('keyboardStateChange', this.onKeyboardStateChange);
  }

  private readonly onKeyboardStateChange = (event: Event): void => {
    const visible = (event as CustomEvent<{ visibility?: boolean }>).detail?.visibility;
    if (!this.epgPickerFor || typeof visible !== 'boolean') return;
    this.epgKeyboardVisible = visible;
    if (!visible) this.updateEpgPointerHover(null);
    this.container.querySelector('.epg-mapping-picker')
      ?.classList.toggle('keyboard-visible', visible);
    if (this.epgKeyboardFrame !== null) cancelAnimationFrame(this.epgKeyboardFrame);
    this.epgKeyboardFrame = requestAnimationFrame(() => {
      this.epgKeyboardFrame = null;
      if (this.epgPickerFor) this.options.render();
    });
  };

  get isEditing(): boolean {
    return this.editing || this.favoriteSelection !== null;
  }

  get isChannelEditing(): boolean {
    return this.editing;
  }

  get isManagingFavorites(): boolean {
    return this.favoriteSelection !== null;
  }

  // The list's mode, which its focus scope reports.
  get mode(): ScopeMode<'live.channels'> {
    // In the order renderGroupPicker draws them.
    if (this.epgOffsetFor !== null) return 'guide-offset';
    if (this.epgPickerFor !== null) return 'guide-picker';
    if (this.newGroupOpen) return 'new-group';
    if (this.groupPickerFor !== null) return 'group-picker';
    if (this.renaming !== null) return 'rename';
    if (this.epgMenuOpen) return 'epg-menu';
    return this.favoriteSelection !== null ? 'favorites' : this.editing ? 'edit' : 'browse';
  }

  get hasGrabbed(): boolean {
    return this.grabbed !== null;
  }

  // A text field or picker takes every key, whatever row holds focus.
  get ownsInput(): boolean {
    return this.renaming !== null || this.newGroupOpen || this.groupPickerFor !== null
      || this.epgPickerFor !== null || this.epgOffsetFor !== null || this.epgMenuOpen;
  }

  get hasGroupPicker(): boolean {
    return this.groupPickerFor !== null;
  }

  trackFocus(el: HTMLElement | null): void {
    if (this.epgPickerFor && this.epgKeyboardVisible
        && el?.dataset.epgPosition !== undefined) {
      return;
    }
    if (this.epgPickerFor && el?.dataset.epgPosition !== undefined) {
      this.epgFocusPosition = parseInt(el.dataset.epgPosition, 10);
    } else if (this.epgPickerFor && el?.classList.contains('epg-mapping-search')) {
      this.epgFocusPosition = -1;
    }
    const target = el ? this.editTargetForElement(el) : null;
    if (target) this.editActionTarget = target;
  }

  enterEditMode(group: ChannelGroupId): void {
    if (this.editing || group === 'builtin:recently-watched') return;
    this.options.onEnterManagement();
    this.options.setLocation(group, this.options.getCurrentPlaylist());
    this.favoriteSelection = null;
    this.editActionTarget = this.nav.focused
      ? this.editTargetForElement(this.nav.focused)
      : null;
    this.editing = true;
    this.grabbed = null;
    this.epgCollapsed = false;
    this.epgMenuOpen = false;
    // Reveal hidden channels so they can be brought back.
    PlaylistService.setIncludeHidden(true);
    this.options.onChannelsChanged();
    this.options.render();
    showToast(t('channel.editModeOn'));
  }

  exitEditMode(): void {
    if (!this.editing && !this.favoriteSelection) return;
    const wasEditingChannels = this.editing;
    // Leaving from the hints returns to the row they acted on, not the top.
    const focused = this.nav.focused;
    const returnTo = focused && this.container.contains(focused) && focused.closest('.edit-hints')
      ? this.editActionTarget : null;
    this.editing = false;
    this.favoriteSelection = null;
    this.grabbed = null;
    this.tidy.cancel();
    // A press still held would otherwise start a drag outside edit mode.
    this.dragCandidate = null;
    this.pendingDragOver = null;
    this.renaming = null;
    this.renameDraft = null;
    this.groupPickerFor = null;
    this.newGroupOpen = false;
    this.epgMenuOpen = false;
    this.epgPickerFor = null;
    this.epgPickerChannel = null;
    this.epgOffsetFor = null;
    this.epgQuery = '';
    this.epgCandidates = [];
    this.releaseEpgSearch();
    this.epgCandidateRevision = -1;
    this.epgFocusPosition = -1;
    this.epgKeyboardVisible = false;
    this.epgVirtualizer.setScrollOffset(0);
    this.editActionTarget = null;
    if (wasEditingChannels) {
      PlaylistService.setIncludeHidden(false);
      this.options.onChannelsChanged();
    }
    if (returnTo) this.refocus = this.refocusKeyFor(returnTo);
    this.options.render();
  }

  private updateEpgPointerHover(target: HTMLElement | null): void {
    const candidate = this.epgPickerFor && this.epgKeyboardVisible
      ? target?.closest<HTMLElement>('[data-epg-position]') ?? null
      : null;
    this.container.querySelectorAll('.epg-mapping-option.pointer-hovered')
      .forEach(element => {
        if (element !== candidate) element.classList.remove('pointer-hovered');
      });
    candidate?.classList.add('pointer-hovered');
  }

  handleBack(): boolean {
    if (this.epgMenuOpen) {
      this.closeEpgMenu();
      return true;
    }
    if (this.newGroupOpen) {
      this.newGroupOpen = false;
      this.options.render();
      return true;
    }
    if (this.epgPickerFor) {
      const key = this.epgPickerFor;
      this.epgPickerFor = null;
      this.epgPickerChannel = null;
      this.epgQuery = '';
      this.epgCandidates = [];
      this.releaseEpgSearch();
      this.epgCandidateRevision = -1;
      this.epgFocusPosition = -1;
      this.epgKeyboardVisible = false;
      this.epgVirtualizer.setScrollOffset(0);
      this.refocus = this.refocusKeyFor({ kind: 'channel', key });
      this.options.render();
      return true;
    }
    if (this.epgOffsetFor) {
      const key = this.epgOffsetFor;
      this.epgOffsetFor = null;
      this.refocus = this.refocusKeyFor({ kind: 'channel', key });
      this.options.render();
      return true;
    }
    if (this.groupPickerFor) {
      const key = this.groupPickerFor;
      this.groupPickerFor = null;
      this.refocus = this.refocusKeyFor({ kind: 'channel', key });
      this.options.render();
      return true;
    }
    if (this.renaming) {
      this.renaming = null;
      this.renameDraft = null;
      this.options.render();
      return true;
    }
    if (this.favoriteSelection) {
      this.exitFavoriteManagement();
      return true;
    }
    if (this.editing) {
      this.exitEditMode();
      return true;
    }
    return false;
  }

  handleAction(action: Action): boolean {
    if (this.favoriteSelection) return this.handleFavoriteAction(action);
    if (!this.editing) return false;
    return this.handleEditAction(action);
  }

  enterFavoriteManagement(): void {
    if (this.editing || this.favoriteSelection) return;
    this.options.onEnterManagement();
    this.favoriteSelection = new Set();
    this.options.render();
  }

  toggleFocusedFavorite(): void {
    const focused = this.nav.focused;
    if (focused?.dataset.channelIndex === undefined) return;
    const channel = PlaylistService.getByIndex(parseInt(focused.dataset.channelIndex, 10));
    if (!channel) return;
    toggleChannelFavorite(channel);
    this.favoriteSelection?.delete(channelKey(channel));
    this.options.render();
  }

  consumePointerClick(): boolean {
    if (!this.suppressPointerClick) return false;
    if (this.pointerClickReset) clearTimeout(this.pointerClickReset);
    this.pointerClickReset = null;
    this.suppressPointerClick = false;
    return true;
  }

  finishPointerDrag(): void {
    this.dragCandidate = null;
    this.pendingDragOver = null;
    this.lastDragPlacement = '';
    if (!this.pointerDragging) return;
    this.pointerDragging = false;
    this.grabbed = null;
    this.options.render();
    this.pointerClickReset = setTimeout(() => {
      this.suppressPointerClick = false;
      this.pointerClickReset = null;
    }, 0);
  }

  // Drop the listeners kept outside the list, once a new list replaces this one.
  dispose(): void {
    this.finishPointerDrag();
    if (this.pointerClickReset) clearTimeout(this.pointerClickReset);
    this.pointerClickReset = null;
    document.removeEventListener('mouseup', this.onDocumentMouseUp);
    document.removeEventListener('click', this.onDocumentClick, true);
    document.removeEventListener('keyboardStateChange', this.onKeyboardStateChange);
    this.stopPointerFollow();
  }

  // Aim the next render's focus at the grabbed row, wherever it scrolled.
  refocusGrabbed(kind: EditTarget['kind']): boolean {
    const grabbed = this.grabbed;
    if (grabbed?.kind !== kind) return false;
    const key = this.refocusKeyFor(grabbed);
    if (!key) return false;
    this.refocus = key;
    return true;
  }

  private refocusKeyFor(target: EditTarget): string | null {
    if (target.kind === 'channel') {
      const index = PlaylistService.indexOfKey(target.key);
      return index < 0 ? null : `ch:${String(index)}`;
    }
    const display = PlaylistService.getGroupsForPlaylist(this.options.getCurrentPlaylist() || undefined)
      .find(name => this.groupKeyForDisplay(name) === target.key);
    return display === undefined ? null : `g:source:${display}`;
  }

  takeRefocusKey(previous: string | null): string | null {
    const key = this.refocus ?? previous;
    this.refocus = null;
    return key;
  }

  focusGroupPicker(previousKey: string | null): HTMLElement | null {
    if (this.epgOffsetFor) {
      return this.container.querySelector<HTMLElement>('[data-epg-offset-reset]');
    }
    if (this.epgPickerFor) {
      if (this.epgFocusPosition >= 0) {
        return this.container.querySelector<HTMLElement>(
          `[data-epg-position="${String(this.epgFocusPosition)}"]`,
        );
      }
      return this.container.querySelector<HTMLElement>('.epg-mapping-search');
    }
    if (this.epgMenuOpen) {
      const options = Array.from(
        this.container.querySelectorAll<HTMLElement>('.edit-epg-menu [data-focusable]'),
      );
      return options.find(option => option.dataset.key === previousKey) ?? options[0] ?? null;
    }
    if (this.groupPickerFor) {
      // The new-group field is the picker's only control while it is open.
      if (this.newGroupOpen) {
        return this.container.querySelector<HTMLElement>('.group-picker .edit-text-input');
      }
      // A render while the picker is open keeps its option; only opening it starts at the top.
      const options = Array.from(
        this.container.querySelectorAll<HTMLElement>('.group-picker [data-focusable]'),
      );
      return options.find(option => option.dataset.key === previousKey) ?? options[0] ?? null;
    }
    return null;
  }

  focusTextInput(): void {
    if (this.epgPickerFor && this.epgFocusPosition >= 0) {
      const option = this.container.querySelector<HTMLElement>(
        `[data-epg-position="${String(this.epgFocusPosition)}"]`,
      );
      if (option && document.activeElement !== option) focusWithoutScroll(option);
      return;
    }
    const input = this.container.querySelector<HTMLInputElement>(
      '.edit-text-input, .epg-mapping-search',
    );
    if (input && document.activeElement !== input) {
      const saved = this.savedCaret;
      this.savedCaret = null;
      input.focus();
      if (saved && saved.input === input && saved.field === this.textFieldId()) {
        input.setSelectionRange(saved.start, saved.end);
      } else {
        input.select();
      }
    }
  }

  private textFieldId(): string {
    if (this.epgPickerFor) return `epg:${this.epgPickerFor}`;
    if (this.newGroupOpen) return 'new-group';
    return this.renaming ? `rename:${this.renaming.kind}:${this.renaming.key}` : '';
  }

  // A caret left in a field would keep the arrows and OK from whatever
  // takes the keys next, such as a prompt a timer raises.
  blurTextInput(): void {
    const active = document.activeElement;
    if (active instanceof HTMLElement && this.container.contains(active)
        && active.matches('.edit-text-input, .epg-mapping-search')) {
      if (active instanceof HTMLInputElement) {
        this.savedCaret = {
          input: active,
          field: this.textFieldId(),
          start: active.selectionStart ?? active.value.length,
          end: active.selectionEnd ?? active.value.length,
        };
      }
      active.blur();
    }
  }

  groupKeyForDisplay(display: string): string {
    return PlaylistService.getGroupKeyForDisplay(display);
  }

  isGroupHidden(key: string): boolean {
    return ChannelCustomizationService.isGroupHidden(key);
  }

  isGroupGrabbed(key: string): boolean {
    return this.grabbed?.kind === 'group' && this.grabbed.key === key;
  }

  renameValue(current: string): string {
    return this.renameDraft ?? current;
  }

  isGroupRenaming(key: string): boolean {
    return this.editing && this.renaming?.kind === 'group' && this.renaming.key === key;
  }

  isChannelHidden(channel: Channel): boolean {
    return ChannelCustomizationService.isChannelHidden(channel);
  }

  isChannelGrabbed(channel: Channel): boolean {
    return this.grabbed?.kind === 'channel' && this.grabbed.key === channelKey(channel);
  }

  isFavoriteSelected(channel: Channel): boolean {
    return this.favoriteSelection?.has(channelKey(channel)) ?? false;
  }

  isChannelRenaming(channel: Channel): boolean {
    return this.editing && this.renaming?.kind === 'channel'
      && this.renaming.key === channelKey(channel);
  }

  renderChannelEditStatus(channel: Channel): Safe | string {
    const hidden = this.isChannelHidden(channel);
    const selected = this.isFavoriteSelected(channel);
    const override = ChannelCustomizationService.overrideFor(channelKey(channel));
    const epgMapped = !!override?.epgChannelId;
    const epgOffset = override?.epgOffsetDeltaMinutes === undefined
      ? null
      : EpgService.getSourceOffsetMinutes(channel) + override.epgOffsetDeltaMinutes;
    return html`
      ${hidden ? html`<div class="hidden-badge">${t('channel.editHidden')}</div>` : ''}
      ${epgMapped
        ? html`
          <div class="epg-mapped-badge">
            <span class="epg-mapped-badge-value">${t('channel.editEpgMapped')}</span>
          </div>
        `
        : ''}
      ${epgOffset === null
        ? ''
        : html`
          <div class="epg-offset-badge" aria-label="${t('settings.timeCorrection')}">
            <span class="epg-offset-badge-icon">${raw(CLOCK_ICON)}</span>
            <span class="epg-offset-badge-value">${formatEpgOffset(epgOffset)}</span>
          </div>
        `}
      ${this.favoriteSelection
        ? html`<div class="favorite-checkbox">${selected ? raw(CHECK_ICON) : ''}</div>`
        : ''}
    `;
  }

  renderFooter(showFavoriteManage: boolean): Safe | string {
    if (this.editing) return this.renderEditHints();
    if (this.favoriteSelection) return this.renderFavoriteHints();
    return showFavoriteManage ? this.renderFavoriteManageHint() : '';
  }

  renderGroupPicker(): Safe | string {
    if (this.epgOffsetFor) return this.renderEpgOffsetPicker();
    if (this.epgPickerFor) return this.renderEpgPicker();
    if (!this.groupPickerFor) return '';
    return html`
      <div class="group-picker" data-nav-container>
        <div class="group-picker-title">${t('channel.editMoveToGroup')}</div>
        ${this.newGroupOpen
          ? html`<input class="edit-text-input" data-key="new-group" data-focusable type="text"
                        placeholder="${t('channel.editNewGroupName')}">`
          : html`
            <div class="group-picker-list">
              <div class="group-picker-option" data-key="gp:source" data-focusable
                   data-group-choice="source">${t('channel.editSourceGroup')}</div>
              ${this.editGroupKeys().map(key => html`
                <div class="group-picker-option" data-key="gp:${key}" data-focusable
                     data-group-choice="${key}">${
                       groupDisplayLabel(ChannelCustomizationService.groupLabel(key))
                     }</div>
              `)}
              <div class="group-picker-option" data-key="gp:new" data-focusable
                   data-group-choice="new">${t('channel.editNewGroup')}</div>
            </div>
          `}
      </div>
    `;
  }

  // The picker is an overlay drawn over the still-navigable channel list, so an
  // untrapped move from its first/last option scores an item behind it. The
  // restriction is released straight after: the picker is re-morphed on every
  // render, so a held element goes stale.
  private movePickerFocus(action: 'up' | 'down', selector = '.group-picker'): void {
    const picker = this.container.querySelector<HTMLElement>(selector);
    this.nav.setRestrict(picker);
    this.nav.move(action);
    this.nav.setRestrict(null);
  }

  private handleEditAction(action: Action): boolean {
    // The inline field owns typing; select commits, back cancels via handleBack.
    if (this.renaming || this.newGroupOpen) {
      if (action === 'select') this.commitTextInput();
      return true;
    }

    if (this.groupPickerFor) {
      if (action === 'up' || action === 'down') this.movePickerFocus(action);
      else if (action === 'select') this.chooseGroupOption();
      return true;
    }
    if (this.epgPickerFor) {
      if (action === 'up' || action === 'down') {
        this.moveEpgFocus(action === 'up' ? -1 : 1);
      }
      else if (action === 'select') this.chooseEpgOption();
      return true;
    }
    if (this.epgOffsetFor) {
      if (action === 'left' || action === 'right') {
        this.adjustEpgOffset(
          action === 'left'
            ? -CONFIG.EPG.OFFSET_STEP_MINUTES
            : CONFIG.EPG.OFFSET_STEP_MINUTES,
        );
      } else if (action === 'select') {
        const delta = this.nav.focused?.dataset.epgOffsetDelta;
        if (delta !== undefined) this.adjustEpgOffset(Number(delta));
        else if (this.nav.focused?.dataset.epgOffsetReset !== undefined) {
          this.resetEpgOffset();
        }
      } else if (action === 'up' || action === 'down') {
        this.movePickerFocus(action);
      }
      return true;
    }
    if (this.epgMenuOpen) {
      if (action === 'yellow') {
        this.exitEditMode();
        return true;
      }
      if (action === 'up' || action === 'down') {
        this.movePickerFocus(action, '.edit-epg-menu');
      } else if (action === 'select') {
        // OK outside the menu (a pointer click) only closes it.
        const focused = this.nav.focused;
        const choice = focused?.closest('.edit-epg-menu') ? focused : null;
        this.closeEpgMenu();
        if (choice?.dataset.epgAction !== undefined) this.openEpgPicker();
        else if (choice?.dataset.epgOffsetAction !== undefined) this.openEpgOffsetPicker();
      }
      return true;
    }

    const buttonAction = this.nav.focused?.dataset.editAction as Action | undefined;
    if (action === 'select' && buttonAction) return this.handleEditAction(buttonAction);
    if (action === 'select' && this.nav.focused?.dataset.epgMenu !== undefined) {
      this.openEpgMenu(this.nav.focused);
      return true;
    }
    if (action === 'select' && this.nav.focused?.dataset.epgAction !== undefined) {
      this.openEpgPicker();
      return true;
    }
    if (action === 'select' && this.nav.focused?.dataset.epgOffsetAction !== undefined) {
      this.openEpgOffsetPicker();
      return true;
    }
    if (action === 'select' && this.nav.focused?.dataset.tidyAction !== undefined) {
      this.tidy.start();
      return true;
    }

    switch (action) {
      case 'yellow':
        this.exitEditMode();
        return true;
      case 'up':
      case 'down':
        if (!this.grabbed) return false;
        this.moveGrabbed(action === 'up' ? -1 : 1);
        return true;
      case 'select':
        this.toggleGrab();
        return true;
      case 'green':
        this.toggleHiddenSelected();
        return true;
      case 'blue':
        this.startRename();
        return true;
      case 'red':
        this.openGroupPicker();
        return true;
      default:
        return false;
    }
  }

  private openEpgMenu(button: HTMLElement): void {
    this.epgMenuLeft = button.offsetLeft;
    this.epgMenuOpen = true;
    this.options.render();
  }

  private closeEpgMenu(): void {
    this.epgMenuOpen = false;
    this.refocus = 'edit:epg-menu';
    this.options.render();
  }

  // Called after each render: a bar whose labels overflow its one row folds
  // its EPG actions into a menu. True when the list must render again;
  // focus on a folded action moves to the menu's button.
  fitToolbar(wantedKey: string | null): boolean {
    if (!this.editing || this.epgCollapsed) return false;
    const bar = this.container.querySelector<HTMLElement>('.edit-hints');
    const last = bar?.lastElementChild;
    if (!bar || !last) return false;
    // Into the end padding counts: the bar's scroll width doesn't show it.
    const end = bar.getBoundingClientRect().right - parseFloat(getComputedStyle(bar).paddingRight);
    // The Tidy up label gives way before anything leaves the bar, so a cut one overflows too.
    const label = bar.querySelector<HTMLElement>('.edit-tidy-label');
    const cut = !!label && labelCut(label);
    if (!cut && last.getBoundingClientRect().right <= end + 0.5) return false;
    this.epgCollapsed = true;
    this.refocus = wantedKey === 'edit:epg' || wantedKey === 'edit:epg-offset'
      ? 'edit:epg-menu' : wantedKey;
    return true;
  }

  private handleFavoriteAction(action: Action): boolean {
    const buttonAction = this.nav.focused?.dataset.favoriteAction as Action | undefined;
    if (action === 'select' && buttonAction) return this.handleFavoriteAction(buttonAction);

    switch (action) {
      case 'up':
      case 'down':
      case 'channel_up':
      case 'channel_down':
        // Management never leaves the list through its ends.
        if (!this.options.stepChannelList(action)
            && this.nav.focused?.dataset.listPosition === undefined) {
          this.nav.move(action === 'up' || action === 'channel_up' ? 'up' : 'down');
        }
        return true;
      case 'left':
      case 'right':
        this.nav.move(action);
        return true;
      case 'select':
        this.activateFavoriteTarget();
        return true;
      case 'blue':
        this.selectAllFavorites();
        return true;
      case 'red':
        this.removeSelectedFavorites();
        return true;
      case 'yellow':
        this.exitFavoriteManagement();
        return true;
      default:
        return true;
    }
  }

  private exitFavoriteManagement(): void {
    if (!this.favoriteSelection) return;
    this.favoriteSelection = null;
    this.options.render();
  }

  private activateFavoriteTarget(): void {
    const focused = this.nav.focused;
    if (!focused) return;
    if (focused.dataset.editChannels !== undefined) {
      this.options.requestEditMode(this.options.getCurrentGroup());
    } else if (focused.dataset.playlist !== undefined) {
      this.options.setLocation('builtin:all', focused.dataset.playlist);
      this.favoriteSelection = null;
      this.options.render();
    } else if (focused.dataset.group !== undefined) {
      this.options.setLocation(
        focused.dataset.group as ChannelGroupId,
        this.options.getCurrentPlaylist(),
      );
      this.favoriteSelection = null;
      this.options.render();
    } else {
      this.toggleFavoriteSelection();
    }
  }

  private toggleFavoriteSelection(): void {
    const focused = this.nav.focused;
    if (!this.favoriteSelection || focused?.dataset.channelIndex === undefined) return;
    const channel = PlaylistService.getByIndex(parseInt(focused.dataset.channelIndex, 10));
    if (!channel) return;
    const key = channelKey(channel);
    if (this.favoriteSelection.has(key)) this.favoriteSelection.delete(key);
    else this.favoriteSelection.add(key);
    this.options.render();
  }

  private selectAllFavorites(): void {
    const selection = this.favoriteSelection;
    if (!selection) return;
    const favorites = PlaylistService.getByGroup(
      'builtin:favorites',
      this.options.getCurrentPlaylist() || undefined,
    );
    const allSelected = favorites.length > 0
      && favorites.every(channel => selection.has(channelKey(channel)));
    selection.clear();
    if (!allSelected) {
      for (const channel of favorites) selection.add(channelKey(channel));
    }
    this.options.render();
  }

  private removeSelectedFavorites(): void {
    if (!this.favoriteSelection?.size) {
      showToast(t('channel.favoriteSelectFirst'));
      return;
    }
    const selected = new Set(this.favoriteSelection);
    for (const channel of PlaylistService.getByGroup('builtin:favorites')) {
      if (!this.favoriteSelection.has(channelKey(channel))) continue;
      for (const alternate of alternateChannelKeys(channel)) selected.add(alternate);
    }
    const saved = StorageService.setFavorites(
      StorageService.getFavorites().filter(key => !selected.has(key)),
    );
    if (!saved) return;
    this.favoriteSelection.clear();
    this.options.render();
  }

  /** The edit target under focus: a channel row, or a source group row. */
  private focusedTarget(): EditTarget | null {
    const focused = this.nav.focused;
    const target = focused ? this.editTargetForElement(focused) : null;
    return target ?? this.editActionTarget;
  }

  private editTargetForElement(el: HTMLElement): EditTarget | null {
    if (el.dataset.recentIndex !== undefined) return null;
    if (el.dataset.channelIndex !== undefined) {
      const channel = PlaylistService.getByIndex(parseInt(el.dataset.channelIndex, 10));
      return channel ? { kind: 'channel', key: channelKey(channel) } : null;
    }
    const group = el.dataset.group;
    if (group && group.indexOf('source:') === 0) {
      return { kind: 'group', key: this.groupKeyForDisplay(group.slice('source:'.length)) };
    }
    return null;
  }

  private toggleGrab(): void {
    const target = this.focusedTarget();
    if (!target) return;
    const same = this.grabbed && this.grabbed.kind === target.kind
      && this.grabbed.key === target.key;
    this.grabbed = same ? null : target;
    this.options.render();
  }

  private moveGrabbed(delta: number): void {
    const grabbed = this.grabbed;
    if (!grabbed) return;

    if (grabbed.kind === 'channel') {
      const list = PlaylistService.getByGroup(
        this.options.getCurrentGroup(),
        this.options.getCurrentPlaylist() || undefined,
      );
      const pos = list.findIndex(channel => channelKey(channel) === grabbed.key);
      const target = list[pos + delta];
      if (pos < 0 || !target) return;
      ChannelCustomizationService.moveChannel(
        PlaylistService.getUnconcealedChannels().map(channelKey),
        grabbed.key,
        channelKey(target),
        delta > 0,
      );
      this.applyEdit();
      this.refocus = `ch:${PlaylistService.indexOfKey(grabbed.key)}`;
      this.options.render();
      return;
    }

    const visibleKeys = PlaylistService.getGroupsForPlaylist(
      this.options.getCurrentPlaylist() || undefined,
    ).map(display => this.groupKeyForDisplay(display));
    const pos = visibleKeys.indexOf(grabbed.key);
    const targetKey = visibleKeys[pos + delta];
    if (pos < 0 || !targetKey) return;
    ChannelCustomizationService.moveGroup(
      this.editGroupKeys(),
      grabbed.key,
      targetKey,
      delta > 0,
    );
    this.applyEdit();
    this.refocus = this.refocusKeyFor(grabbed);
    this.options.render();
  }

  private onPointerDown(event: MouseEvent): void {
    if (!this.editing || this.favoriteSelection || event.button !== 0 || this.renaming
        || this.groupPickerFor || this.newGroupOpen) return;
    const el = this.focusableAt(event.clientX, event.clientY);
    const target = el ? this.editTargetForElement(el) : null;
    if (!el || !target) return;
    this.nav.focus(el);
    this.dragCandidate = { target, x: event.clientX, y: event.clientY };
    this.lastDragPlacement = '';
  }

  private dragOver(el: HTMLElement, at = Focus.pointerPosition()): void {
    this.pendingDragOver = null;
    const candidate = this.dragCandidate;
    if (!candidate || !this.container.contains(el)) return;
    const target = this.editTargetForElement(el);
    if (!target || target.kind !== candidate.target.kind
        || target.key === candidate.target.key) return;

    if (!this.pointerDragging) {
      if (!at || Math.abs(at.x - candidate.x) + Math.abs(at.y - candidate.y) < DRAG_START_DISTANCE) {
        this.pendingDragOver = el;
        return;
      }
      this.pointerDragging = true;
      if (this.pointerClickReset) clearTimeout(this.pointerClickReset);
      this.pointerClickReset = null;
      this.suppressPointerClick = true;
      this.grabbed = candidate.target;
      this.setDragRefocus(candidate.target);
      this.options.render();
    }

    const after = this.rowPosition(el) > this.grabbedPosition();
    const placement = `${target.kind}:${target.key}:${after ? 'after' : 'before'}`;
    if (placement === this.lastDragPlacement) return;
    this.lastDragPlacement = placement;
    this.movePointerGrabbed(target, after);
  }

  private rowPosition(el: Element): number {
    const row = el as HTMLElement;
    return parseInt(row.dataset.listPosition ?? row.dataset.groupPosition ?? '-1', 10);
  }

  // Where the grabbed row sits now, even scrolled out of the rendered
  // window; rows below it take it after them.
  private grabbedPosition(): number {
    const key = this.grabbed ? this.refocusKeyFor(this.grabbed) : null;
    return key ? this.options.rowPosition(key) : -1;
  }

  private movePointerGrabbed(target: EditTarget, after: boolean): void {
    const grabbed = this.grabbed;
    if (!grabbed || grabbed.kind !== target.kind) return;

    if (grabbed.kind === 'channel' && target.kind === 'channel') {
      ChannelCustomizationService.moveChannel(
        PlaylistService.getUnconcealedChannels().map(channelKey),
        grabbed.key,
        target.key,
        after,
      );
    } else if (grabbed.kind === 'group' && target.kind === 'group') {
      ChannelCustomizationService.moveGroup(
        this.editGroupKeys(),
        grabbed.key,
        target.key,
        after,
      );
    }
    this.applyEdit();
    this.setDragRefocus(grabbed);
    this.options.render();
  }

  private setDragRefocus(target: EditTarget): void {
    if (target.kind === 'channel') {
      this.refocus = `ch:${PlaylistService.indexOfKey(target.key)}`;
    }
  }

  private focusableAt(x: number, y: number): HTMLElement | null {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-focusable]');
    return el && this.container.contains(el) ? el : null;
  }

  private toggleHiddenSelected(): void {
    const target = this.grabbed;
    if (!target) {
      showToast(t('channel.editSelectFirst'));
      return;
    }
    if (target.kind === 'channel') ChannelCustomizationService.toggleHidden(target.key);
    else ChannelCustomizationService.toggleGroupHidden(target.key);
    this.applyEdit();
    this.refocus = this.refocusKeyFor(target);
    this.options.render();
  }

  private startRename(): void {
    const target = this.grabbed;
    if (!target) {
      showToast(t('channel.editSelectFirst'));
      return;
    }
    this.renaming = target;
    this.renameDraft = null;
    this.refocus = this.refocusKeyFor(target);
    this.options.render();
  }

  private commitTextInput(): void {
    const input = this.container.querySelector<HTMLInputElement>('.edit-text-input');
    const value = input?.value ?? '';
    if (this.newGroupOpen) {
      const key = this.groupPickerFor;
      if (key && value.trim() && this.groupNameExists(null, value)) {
        showToast(t('channel.editGroupExists'));
        return;
      }
      this.newGroupOpen = false;
      this.groupPickerFor = null;
      if (key && value.trim()) ChannelCustomizationService.setGroup(key, value);
      this.applyEdit();
      if (key) this.refocus = `ch:${PlaylistService.indexOfKey(key)}`;
      this.options.render();
      return;
    }

    const target = this.renaming;
    if (target && !input) {
      // Committing without the field would save an empty name; bring the row back.
      this.refocus = this.refocusKeyFor(target);
      log.debug('Restored rename row', 'event=channel_edit.rename.restored', `kind=${target.kind}`);
      this.options.render();
      return;
    }
    if (target) {
      if (target.kind === 'group' && this.groupNameExists(target.key, value)) {
        showToast(t('channel.editGroupExists'));
        return;
      }
      this.renaming = null;
      this.renameDraft = null;
      if (target.kind === 'channel') ChannelCustomizationService.rename(target.key, value);
      else ChannelCustomizationService.renameGroup(target.key, value);
      this.applyEdit();
      if (target.kind === 'channel') {
        this.refocus = `ch:${PlaylistService.indexOfKey(target.key)}`;
      }
    }
    this.options.render();
  }

  private groupNameExists(targetKey: string | null, value: string): boolean {
    const normalized = value.trim().toLowerCase();
    if (!normalized) return false;
    return this.editGroupKeys().some((key) => key !== targetKey
      && groupDisplayLabel(ChannelCustomizationService.groupLabel(key))
        .trim().toLowerCase() === normalized);
  }

  private openGroupPicker(): void {
    const target = this.grabbed;
    if (!target) {
      showToast(t('channel.editSelectFirst'));
      return;
    }
    if (target.kind !== 'channel') return;
    this.groupPickerFor = target.key;
    this.options.render();
  }

  private chooseGroupOption(): void {
    const choice = this.nav.focused?.dataset.groupChoice;
    const key = this.groupPickerFor;
    if (!choice || !key) return;
    if (choice === 'new') {
      this.newGroupOpen = true;
      this.options.render();
      return;
    }
    ChannelCustomizationService.setGroup(key, choice === 'source' ? '' : choice);
    this.groupPickerFor = null;
    this.applyEdit();
    this.refocus = `ch:${PlaylistService.indexOfKey(key)}`;
    this.options.render();
  }

  private openEpgPicker(): void {
    const target = this.grabbed;
    if (!target || target.kind !== 'channel') {
      showToast(t('channel.editSelectChannel'));
      return;
    }
    const index = PlaylistService.indexOfKey(target.key);
    const channel = PlaylistService.getByIndex(index);
    if (!channel) return;
    this.epgPickerFor = target.key;
    this.epgPickerChannel = channel;
    this.epgQuery = channel.sourceName ?? channel.name;
    this.epgDefaultQuery = this.epgQuery;
    this.startEpgSearch(channel);
    void this.requestEpgAiPicks(channel, target.key);
    this.epgFocusPosition = -1;
    this.epgKeyboardVisible = false;
    this.epgVirtualizer.setScrollOffset(0);
    this.options.render();
  }

  private openEpgOffsetPicker(): void {
    const target = this.grabbed;
    if (!target || target.kind !== 'channel') {
      showToast(t('channel.editSelectChannel'));
      return;
    }
    const channel = PlaylistService.getByIndex(PlaylistService.indexOfKey(target.key));
    const epgId = channel ? EpgService.findChannelId(channel) : null;
    if (!channel || !epgId || !EpgService.getProgrammes(epgId)?.length) {
      showToast(t('channel.editEpgOffsetUnavailable'));
      return;
    }
    this.epgOffsetFor = target.key;
    this.options.render();
  }

  private adjustEpgOffset(delta: number): void {
    const key = this.epgOffsetFor;
    if (!key || !Number.isFinite(delta)) return;
    const channel = PlaylistService.getByIndex(PlaylistService.indexOfKey(key));
    if (!channel) return;
    const source = EpgService.getSourceOffsetMinutes(channel);
    const deltaMinutes =
      ChannelCustomizationService.overrideFor(key)?.epgOffsetDeltaMinutes ?? 0;
    const current = source + deltaMinutes;
    const next = Math.max(
      -CONFIG.EPG.OFFSET_MAX_MINUTES,
      Math.min(CONFIG.EPG.OFFSET_MAX_MINUTES, current + delta),
    );
    ChannelCustomizationService.setEpgOffsetDelta(key, next - source);
    this.options.onEpgOffsetChanged();
    this.options.render();
  }

  private resetEpgOffset(): void {
    const key = this.epgOffsetFor;
    if (!key) return;
    ChannelCustomizationService.setEpgOffsetDelta(key, null);
    this.options.onEpgOffsetChanged();
    this.options.render();
  }

  private renderEpgOffsetPicker(): Safe | string {
    const key = this.epgOffsetFor;
    if (!key) return '';
    const channel = PlaylistService.getByIndex(PlaylistService.indexOfKey(key));
    if (!channel) return '';
    const source = EpgService.getSourceOffsetMinutes(channel);
    const deltaMinutes =
      ChannelCustomizationService.overrideFor(key)?.epgOffsetDeltaMinutes ?? 0;
    const current = source + deltaMinutes;
    return html`
      <div class="group-picker epg-offset-picker" data-nav-container>
        <div class="group-picker-title">${
          t('settings.timeCorrection')
        }: ${
          channel.name
        }</div>
        <div class="epg-offset-current">${formatEpgOffset(current)}</div>
        <div class="channel-epg-offset-controls">
          <button class="group-picker-option channel-epg-offset-step"
                  data-key="epg-offset:earlier"
                  data-focusable data-epg-offset-delta="-${CONFIG.EPG.OFFSET_STEP_MINUTES}"
                  aria-label="${t('settings.offsetEarlier')}">-</button>
          <button class="group-picker-option channel-epg-offset-source"
                  data-key="epg-offset:source"
                  data-focusable data-epg-offset-reset>
            ${t('channel.editEpgOffsetFollowSource', {
              offset: formatEpgOffset(source),
            })}
          </button>
          <button class="group-picker-option channel-epg-offset-step"
                  data-key="epg-offset:later"
                  data-focusable data-epg-offset-delta="${CONFIG.EPG.OFFSET_STEP_MINUTES}"
                  aria-label="${t('settings.offsetLater')}">+</button>
        </div>
        <div class="epg-offset-hint">${t('channel.editEpgOffsetHint')}</div>
        ${this.renderOverlayBackHint()}
      </div>
    `;
  }

  private renderOverlayBackHint(): Safe {
    return html`
      <div class="channel-edit-overlay-back">
        ${backKey()}
        <span>${t('common.back')}</span>
      </div>
    `;
  }

  private startEpgSearch(channel: Channel): void {
    const generation = ++this.epgSearchGeneration;
    this.epgPickerChannel = channel;
    this.epgMappingEntries = EpgService.getMappingSearchEntries(channel);
    if (this.epgAiPicks.length) {
      // A guide that changed under the picker may have lost a pick's channel.
      const ids = this.epgMappingEntries.map(entry => entry.id);
      this.epgAiPicks = this.epgAiPicks.filter(pick => ids.indexOf(pick.id) >= 0);
    }
    this.epgCandidates = [];
    this.epgSearchPending = true;
    this.epgSearchResultQuery = '';
    this.epgPendingFocusDelta = 0;
    this.epgCandidateRevision = EpgService.mappingRevision;
    void this.updateEpgCandidates(generation);
  }

  private async updateEpgCandidates(generation: number): Promise<void> {
    const key = this.epgPickerFor;
    const channel = this.epgPickerChannel;
    if (!key || !channel) return;
    const query = this.epgQuery;
    const selectedId = ChannelCustomizationService.overrideFor(key)?.epgChannelId ?? '';
    const similarLimit = query.trim() ? EPG_SIMILAR_LIMIT : 0;
    try {
      const result = await this.epgSearch.queryWithSimilar(this.epgMappingEntries, query, selectedId, similarLimit);
      if (generation !== this.epgSearchGeneration
          || key !== this.epgPickerFor
          || query !== this.epgQuery) return;
      this.setEpgCandidates(query, result.items, result.similar, selectedId);
    } catch (error) {
      if (generation !== this.epgSearchGeneration || key !== this.epgPickerFor) return;
      if (!isIndexRetryPending(error)) {
        log.error(
          'Worker search failed; using main-thread fallback',
          'event=search.worker.fallback.used',
          'scope=mapping',
          'owner=epg-mapping',
          error,
        );
      }
      let list = EpgService.getLocalMappingCandidates(channel, query);
      let similar = false;
      // While the worker waits to index again, every keystroke lands here;
      // scoring the whole guide on the page each time would stall typing.
      if (similarLimit && !isIndexRetryPending(error) && list.every(candidate => candidate.id === selectedId)) {
        const alike = EpgService.getSimilarMappingCandidates(channel, query, similarLimit, selectedId).candidates;
        list = list.concat(alike);
        similar = alike.length > 0;
      }
      this.setEpgCandidates(query, list, similar, selectedId);
    }
    this.epgSearchPending = false;
    this.epgSearchResultQuery = query;
    while (this.epgPendingFocusDelta !== 0) {
      const delta = this.epgPendingFocusDelta > 0 ? 1 : -1;
      this.epgPendingFocusDelta -= delta;
      const next = this.epgFocusPosition < 0
        ? (delta > 0 ? 0 : -1)
        : this.epgFocusPosition + delta;
      this.epgFocusPosition = next < 0
        ? -1
        : Math.min(this.epgCandidates.length, next);
    }
    this.revealEpgFocus();
    this.options.render();
  }

  private revealEpgFocus(): void {
    if (this.epgFocusPosition < 0) return;
    this.syncEpgItemSizes();
    const list = this.container.querySelector<HTMLElement>('.epg-mapping-list');
    this.epgVirtualizer.ensureVisible(this.epgFocusPosition, list?.clientHeight || EPG_VIEWPORT_HEIGHT);
  }

  // `similar`: the list holds names alike the search after the current pick,
  // because nothing else contains it. AI picks lead the list under the search
  // the picker opened with.
  private setEpgCandidates(query: string, list: EpgMappingCandidate[], similar: boolean, selectedId: string): void {
    this.epgSimilar = similar;
    this.epgSelectedId = selectedId;
    this.epgCandidates = this.withAiPicks(list, query);
  }

  private withAiPicks(list: EpgMappingCandidate[], query: string): PickerCandidate[] {
    if (!this.epgAiPicks.length || query !== this.epgDefaultQuery) return list;
    const ids = this.epgAiPicks.map(pick => pick.id);
    return this.epgAiPicks.map((pick): PickerCandidate => ({ ...pick, ai: true }))
      .concat(list.filter(candidate => ids.indexOf(candidate.id) < 0));
  }

  // The candidate index of the first similar name, which the caption heads; -1 for none.
  private epgSimilarStart(): number {
    if (!this.epgSimilar) return -1;
    return this.epgCandidates.findIndex(candidate => !candidate.ai && candidate.id !== this.epgSelectedId);
  }

  // Rows are one height, but the first similar name also makes room above it for the caption.
  private syncEpgItemSizes(): void {
    const count = this.epgCandidates.length + 1;
    const captionAt = this.epgSimilarStart() + 1;
    const shape = `${String(count)}:${String(captionAt)}`;
    if (shape === this.epgItemShape) return;
    this.epgItemShape = shape;
    const sizes: number[] = [];
    for (let position = 0; position < count; position++) {
      sizes.push(EPG_OPTION_HEIGHT + (captionAt > 0 && position === captionAt ? EPG_CAPTION_HEIGHT : 0));
    }
    this.epgVirtualizer.setItemSizes(sizes);
  }

  // Where row `position` starts: its caption, if it has one, sits above it.
  private epgRowTop(position: number): number {
    const captionAt = this.epgSimilarStart() + 1;
    return this.epgVirtualizer.getItemOffset(position) + (captionAt > 0 && position === captionAt ? EPG_CAPTION_HEIGHT : 0);
  }

  // The first row that starts at or below `offset`.
  private firstEpgRowFrom(offset: number): number {
    let low = 0;
    let high = this.epgCandidates.length + 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.epgRowTop(middle) < offset) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  // Asks the AI model which of the most alike guide channels is this one,
  // unless one already has the channel's name.
  private async requestEpgAiPicks(channel: Channel, key: string): Promise<void> {
    this.epgAiPicks = [];
    if (!LlmService.isReady(EPG_MATCH_FEATURE)) return;
    const name = channel.sourceName ?? channel.name;
    const entries = this.epgMappingEntries;
    let similar: EpgMappingCandidate[];
    let sameName: boolean;
    try {
      const result = await this.epgSearch.similar(entries, name, EPG_MATCH_CANDIDATES);
      similar = result.items;
      sameName = result.sameName;
    } catch (error) {
      if (this.epgPickerFor !== key || this.epgMappingEntries !== entries) return;
      // Scoring the whole guide on the page stalls the TV; wait for the worker.
      if (isIndexRetryPending(error)) return;
      const result = EpgService.getSimilarMappingCandidates(channel, name, EPG_MATCH_CANDIDATES);
      similar = result.candidates;
      sameName = result.sameName;
    }
    if (this.epgPickerFor !== key || this.epgMappingEntries !== entries) return;
    if (!similar.length || sameName) return;
    const abort = new AbortController();
    this.epgAiAbort = abort;
    let ids: string[];
    try {
      ids = await suggestGuideMatches({ name, group: channel.group }, similar, abort.signal);
    } catch (error) {
      if (abort.signal.aborted || this.epgPickerFor !== key) return;
      const reason = error instanceof LlmError ? error.reason : 'network';
      log.warn('AI EPG match failed', 'event=epg.match.ai', 'outcome=failed', `reason=${reason}`,
        `candidates=${similar.length}`, 'picks=0');
      return;
    }
    if (abort.signal.aborted || this.epgPickerFor !== key) return;
    this.epgAiAbort = null;
    log.info('AI EPG match', 'event=epg.match.ai', `outcome=${ids.length ? 'found' : 'none'}`,
      `candidates=${similar.length}`, `picks=${ids.length}`);
    // The guide may have changed while the model answered.
    if (!ids.length || this.epgMappingEntries !== entries) return;
    this.epgAiPicks = ids.map(id => similar.filter(candidate => candidate.id === id)[0]);
    if (this.epgSearchPending) return;
    // Keep the focused row, or with focus in the search box the first row
    // in view, where it is on screen as the picks join the top.
    const before = this.epgFocusPosition;
    this.syncEpgItemSizes();
    const scrollOffset = this.epgVirtualizer.scrollOffset;
    const anchor = before > 0 ? before : scrollOffset > 0 ? this.firstEpgRowFrom(scrollOffset) : 0;
    const anchorId = anchor > 0 ? this.epgCandidates[anchor - 1]?.id : undefined;
    const topBefore = anchor > 0 ? this.epgRowTop(anchor) : 0;
    this.epgCandidates = this.withAiPicks(this.epgCandidates.filter(candidate => !candidate.ai), this.epgQuery);
    if (anchorId !== undefined) {
      const index = this.epgCandidates.findIndex(candidate => candidate.id === anchorId);
      if (index >= 0) {
        this.syncEpgItemSizes();
        if (before > 0) this.epgFocusPosition = index + 1;
        const list = this.container.querySelector<HTMLElement>('.epg-mapping-list');
        const viewportHeight = list?.clientHeight || EPG_VIEWPORT_HEIGHT;
        const maxOffset = Math.max(0, this.epgVirtualizer.getTotalSize(this.epgCandidates.length + 1) - viewportHeight);
        const shift = this.epgRowTop(index + 1) - topBefore;
        this.epgVirtualizer.setScrollOffset(Math.min(scrollOffset + shift, maxOffset));
      }
    }
    this.revealEpgFocus();
    this.options.render();
  }

  private releaseEpgSearch(): void {
    this.epgAiAbort?.abort();
    this.epgAiAbort = null;
    this.epgAiPicks = [];
    this.epgSimilar = false;
    this.epgSearchGeneration++;
    this.epgMappingEntries = [];
    this.epgSearchPending = false;
    this.epgSearchResultQuery = '';
    this.epgPendingFocusDelta = 0;
    this.epgSearch.release();
  }

  private moveEpgFocus(delta: number): void {
    if (!this.epgPickerFor) return;
    if (this.epgSearchPending) {
      this.epgPendingFocusDelta += delta;
      return;
    }
    const itemCount = this.epgCandidates.length + 1;
    const next = this.epgFocusPosition < 0
      ? (delta > 0 ? 0 : -1)
      : this.epgFocusPosition + delta;
    if (next < 0) {
      this.epgFocusPosition = -1;
      this.options.render();
      return;
    }
    this.epgFocusPosition = Math.min(itemCount - 1, next);
    this.revealEpgFocus();
    this.options.render();
  }

  private chooseEpgOption(): void {
    const id = this.nav.focused?.dataset.epgChannel;
    const key = this.epgPickerFor;
    if (id === undefined || !key) return;
    ChannelCustomizationService.setEpgChannel(key, id);
    this.epgPickerFor = null;
    this.epgPickerChannel = null;
    this.epgQuery = '';
    this.epgCandidates = [];
    this.releaseEpgSearch();
    this.epgCandidateRevision = -1;
    this.epgFocusPosition = -1;
    this.epgKeyboardVisible = false;
    this.epgVirtualizer.setScrollOffset(0);
    this.refocus = `ch:${PlaylistService.indexOfKey(key)}`;
    this.options.onEpgMappingChanged();
    this.options.render();
  }

  private renderEpgPicker(): Safe | string {
    const key = this.epgPickerFor;
    if (!key) return '';
    const channel = this.epgPickerChannel;
    if (!channel) return '';
    if (this.epgCandidateRevision !== EpgService.mappingRevision) {
      this.startEpgSearch(channel);
    }
    const current = ChannelCustomizationService.overrideFor(key)?.epgChannelId ?? '';
    const candidates = this.epgCandidates;
    const itemCount = candidates.length + 1;
    this.syncEpgItemSizes();
    // The caption sits in the room the first similar name's row makes above it.
    const captionAt = this.epgSimilarStart() + 1;
    const previousList = this.container.querySelector<HTMLElement>('.epg-mapping-list');
    const viewportHeight = previousList?.clientHeight || EPG_VIEWPORT_HEIGHT;
    const range = this.epgVirtualizer.getRange(itemCount, viewportHeight);
    const candidateStart = Math.max(0, range.start - 1);
    const candidateEnd = Math.max(0, range.end - 1);
    const totalHeight = this.epgVirtualizer.getTotalSize(itemCount)
      + (candidates.length ? 0 : 48);
    return html`
      <div class="group-picker epg-mapping-picker ${
        this.epgKeyboardVisible ? 'keyboard-visible' : ''
      }" data-nav-container>
        <div class="epg-mapping-heading">
          <div class="group-picker-title">${
            t('channel.editEpgTitle', { name: channel.name })
          }</div>
        </div>
        <label class="epg-mapping-search-wrap">
          <span class="epg-mapping-search-icon">${raw(SEARCH_ICON)}</span>
          <input class="epg-mapping-search" data-key="epg-search"
                 type="text" value="${this.epgQuery}"
                 data-search-query="${this.epgSearchResultQuery}"
                 data-search-pending="${this.epgSearchPending ? 'true' : 'false'}"
                 placeholder="${t('channel.editEpgSearch')}">
        </label>
        <div class="group-picker-list epg-mapping-list">
          <div class="epg-mapping-spacer" style="height:${totalHeight}px">
            ${range.start === 0
              ? html`
                <div class="group-picker-option epg-mapping-option ${
                  current ? '' : 'active'
                }" style="top:0px" data-key="epg:auto" data-focusable
                     tabindex="-1" data-epg-position="0" data-epg-channel="">
                  <span>${t('channel.editEpgAutomatic')}</span>
                </div>
              `
              : ''}
            ${captionAt > 0 && captionAt >= range.start && captionAt < range.end
              ? html`<div class="epg-mapping-caption" data-key="epg-similar"
                     style="top:${this.epgVirtualizer.getItemOffset(captionAt)}px">${
                t('channel.editEpgSimilar')
              }</div>`
              : ''}
            ${candidates.slice(candidateStart, candidateEnd).map((candidate, offset) => {
              const position = candidateStart + offset + 1;
              const top = this.epgVirtualizer.getItemOffset(position)
                + (position === captionAt ? EPG_CAPTION_HEIGHT : 0);
              return html`
                <div class="group-picker-option epg-mapping-option ${
                  candidate.id === current ? 'active' : ''
                }" style="top:${top}px"
                     data-key="epg:${candidate.id}" data-focusable
                     tabindex="-1" data-epg-position="${position}"
                     data-epg-channel="${candidate.id}">
                  <span class="epg-mapping-name">${candidate.name}</span>
                  <span class="epg-mapping-meta">${candidate.ai
                    ? html`<span class="epg-mapping-ai">${t('channel.editEpgAiSuggestion')}</span>`
                    : ''}${candidate.channelId} - ${
                    candidate.sourceName
                  }</span>
                </div>
              `;
            })}
            ${!candidates.length
              ? html`<div class="epg-mapping-empty">${t('channel.editEpgEmpty')}</div>`
              : ''}
          </div>
        </div>
        ${this.renderOverlayBackHint()}
      </div>
    `;
  }

  syncEpgPickerScroll(): void {
    const list = this.container.querySelector<HTMLElement>('.epg-mapping-list');
    if (list && Math.abs(list.scrollTop - this.epgVirtualizer.scrollOffset) >= 1) {
      list.scrollTop = this.epgVirtualizer.scrollOffset;
    }
  }

  /** Re-derive the channel list from the changed customization. */
  private applyEdit(): void {
    PlaylistService.applyCustomization();
    this.options.onChannelsChanged();
  }

  private currentListLabel(): string {
    const group = this.options.getCurrentGroup();
    if (group === 'builtin:all') return t('common.all');
    if (group === 'builtin:favorites') return t('channel.favorites');
    const key = group.slice('source:'.length);
    return groupDisplayLabel(ChannelCustomizationService.groupLabel(key));
  }

  private editGroupKeys(): string[] {
    const keys = new Set<string>();
    for (const channel of PlaylistService.getUnconcealedChannels()) {
      const key = groupKeyOf(channel);
      if (key) keys.add(key);
    }
    for (const name of ChannelCustomizationService.customGroups) keys.add(name);
    return ChannelCustomizationService.sortGroupKeys(Array.from(keys));
  }

  private renderEditHints(): Safe {
    const grabbed = !!this.grabbed;
    return html`
      <div class="edit-hints"
           data-nav-container data-nav-leave-left="" data-nav-leave-right="" data-nav-leave-down="">
        ${okHint(grabbed ? t('channel.editDrop') : t('channel.editGrab'))}
        ${keyHint('green', t('channel.editHide'), 'edit:green', { 'data-edit-action': 'green' })}
        ${keyHint('blue', t('channel.editRename'), 'edit:blue', { 'data-edit-action': 'blue' })}
        ${keyHint('red', t('channel.editGroup'), 'edit:red', { 'data-edit-action': 'red' })}
        ${this.epgCollapsed ? this.renderEpgMenu() : html`
          <button class="edit-hint edit-action" data-key="edit:epg" data-focusable
                  data-epg-action>
            <span class="edit-action-icon">${raw(GUIDE_ICON)}</span>
            <span>${t('channel.editEpg')}</span>
          </button>
          <button class="edit-hint edit-action" data-key="edit:epg-offset" data-focusable
                  data-epg-offset-action>
            <span class="edit-action-icon">${raw(CLOCK_ICON)}</span>
            <span>${t('settings.timeCorrection')}</span>
          </button>
        `}
        <button class="edit-hint edit-action" data-key="edit:tidy" data-focusable
                data-tidy-action>
          <span class="edit-action-icon">${raw(TIDY_ICON)}</span>
          <span class="edit-tidy-label">${this.tidy.label}</span>
        </button>
        ${doneHint('edit:yellow', { 'data-edit-action': 'yellow' })}
      </div>
    `;
  }

  // The EPG actions folded into one button, and its menu above it.
  private renderEpgMenu(): Safe {
    return html`
      <button class="edit-hint edit-action" data-key="edit:epg-menu" data-focusable
              data-epg-menu aria-haspopup="true" aria-expanded="${this.epgMenuOpen ? 'true' : 'false'}">
        <span class="edit-action-icon">${raw(GUIDE_ICON)}</span>
        <span>${t('channel.editEpgMenu')}</span>
      </button>
      ${this.epgMenuOpen ? html`
        <div class="edit-epg-menu" data-key="edit:epg-menu-list" data-nav-container data-nav-straight
             style="left:${this.epgMenuLeft}px">
          <div class="group-picker-option" data-key="edit:epg" data-focusable data-epg-action>
            <span class="edit-action-icon">${raw(GUIDE_ICON)}</span>
            <span>${t('channel.editEpg')}</span>
          </div>
          <div class="group-picker-option" data-key="edit:epg-offset" data-focusable
               data-epg-offset-action>
            <span class="edit-action-icon">${raw(CLOCK_ICON)}</span>
            <span>${t('settings.timeCorrection')}</span>
          </div>
        </div>
      ` : ''}
    `;
  }

  private renderFavoriteHints(): Safe {
    const selected = this.favoriteSelection?.size ?? 0;
    const total = PlaylistService.getByGroup(
      'builtin:favorites',
      this.options.getCurrentPlaylist() || undefined,
    ).length;
    const selectAllLabel = total > 0 && selected === total
      ? t('channel.favoriteDeselectAll')
      : t('channel.favoriteSelectAll');
    return html`
      <div class="edit-hints favorite-hints"
           data-nav-container data-nav-leave-left="" data-nav-leave-right="" data-nav-leave-down="">
        ${okHint(t('channel.favoriteSelect'))}
        ${keyHint('blue', selectAllLabel, 'favorite:blue', { 'data-favorite-action': 'blue' })}
        ${keyHint('red', t('channel.favoriteRemoveSelected', { count: selected }), 'favorite:red',
          { 'data-favorite-action': 'red' })}
        ${doneHint('favorite:yellow', { 'data-favorite-action': 'yellow' })}
      </div>
    `;
  }

  private renderFavoriteManageHint(): Safe {
    return html`
      <div class="edit-hints favorite-manage-hint"
           data-nav-container data-nav-leave-left="" data-nav-leave-right="" data-nav-leave-down="">
        <button class="edit-hint edit-action" data-key="favorite:manage"
                data-focusable data-favorite-manage>
          ${t('channel.favoriteManage')}
        </button>
      </div>
    `;
  }
}
