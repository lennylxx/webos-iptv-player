import type {
  Action,
  CatalogCategoryTarget,
  CatalogItemTarget,
  Channel,
  LiveChannelTarget,
  LiveGroupTarget,
  ParentalItemTarget,
  ParentalAiVerdict,
  ParentalParentTarget,
  ParentalUnlockDuration,
  PlaylistEntry,
  SeriesCategory,
  SeriesItem,
  VodCategory,
  VodItem,
} from '../types';
import { html, raw, type Safe } from '../utils/dom';
import { morph } from '../utils/morph';
import { VirtualList } from '../utils/virtual-list';
import { VirtualScrollGuard } from '../utils/virtual-scroll';
import { SpatialNav, isFocusMove } from '../navigation/spatial-nav';
import { Focus, Tier, type FocusScope, type Via } from '../navigation/focus-scope';
import { InputMode } from '../navigation/input-mode';
import { isHovered } from '../navigation/focus-ring';
import { StorageService } from '../services/storage-service';
import { PlaylistService } from '../services/playlist-service';
import { channelKey, groupDisplayLabel } from '../utils/channel';
import { isEnabledXtreamAccount, isSourceEnabled, selectedXtreamAccount } from '../utils/playlist';
import {
  loadSeries,
  loadSeriesCategories,
  loadVodCategories,
  loadVodStreams,
} from '../services/xtream-catalog';
import { loadCatalogMemberships } from '../services/catalog-memberships';
import { catalogCategoryIds } from '../utils/catalog-items';
import { ParentalControlService, liveParentalRequest, parentalTargetKey } from '../services/parental-control';
import { t, tp } from '../i18n';
import { createLogger } from '../utils/logger';
import { CONFIG } from '../config';
import { AI_ICON, LOCK_ICON } from './icons';
import { doneHint, keyHint, okHint } from './key-hints';
import { AccountSwitcher } from './account-switcher';
import { lockBadge } from './parental-badge';
import { sourceToggle, toggleGroup } from './toggle-controls';
import { ConfirmationPrompt } from './confirmation-prompt';
import { showToast } from './toast';
import { isAdultGroupName } from '../utils/group-genre';
import { ChannelCustomizationService } from '../services/channel-customization';
import { SuggestionReview, type ReviewDecision, type ReviewItem } from './suggestion-review';
import { LlmService } from '../services/llm/llm-service';
import {
  PARENTAL_AI_FEATURE,
  planBatches,
  suggestAdultGroups,
  type ParentalAiGroup,
} from '../services/parental-ai-suggestions';

const log = createLogger('ParentalControls');

// A 58px row plus its 6px bottom margin; the list's 4px top padding sits above row 0.
const ROW_STRIDE = 64;
const LIST_PADDING = 4;
const LIST_OVERSCAN = 8;
const FALLBACK_LIST_HEIGHT = 600;
const AI_SAMPLES = 3;

type ListKind = 'group' | 'item';
// The on/off switch is shared markup without a key of its own.
const ENABLED_KEY = 'parental-enabled';

function rowKey(kind: ListKind, key: string): string {
  return `${kind}|${key}`;
}

type SourceKind = 'live' | 'vod' | 'series';

interface SourceEntry {
  key: string;
  kind: SourceKind;
  account: PlaylistEntry;
}

interface GroupEntry {
  key: string;
  name: string;
  count: number | null;
  // Adult by name or source metadata; offered for locking, never locked silently.
  suggested: boolean;
  target: ParentalParentTarget;
  ruleKey?: string;
  // Live groups know their channels up front, so a partial lock can show a count.
  members: ItemEntry[] | null;
}

interface ItemEntry {
  key: string;
  name: string;
  target: ParentalItemTarget;
  ruleKey?: string;
  // A channel or title inherits protection from any of its groups.
  parents?: Array<LiveGroupTarget | CatalogCategoryTarget>;
}

interface RuleSummary {
  lockedGroups: number;
  suggestions: GroupEntry[];
  mixedGroups: Set<string>;
  exceptions: number;
}

function groupTarget(group: GroupEntry): LiveGroupTarget | CatalogCategoryTarget {
  return group.target as LiveGroupTarget | CatalogCategoryTarget;
}

// Built on first use: most rows of a 50,000-row catalog never need it.
function ruleKey(entry: GroupEntry | ItemEntry): string {
  return entry.ruleKey ?? (entry.ruleKey = parentalTargetKey(entry.target));
}

// Chinese runs sentences together after its full stop.
function joinSentences(first: string, second: string): string {
  if (!first || !second) return first || second;
  return /[。！？]$/.test(first) ? `${first}${second}` : `${first} ${second}`;
}

function channelKeyOf(item: ItemEntry): string {
  return (item.target as LiveChannelTarget).channelKey;
}

function itemTarget(item: ItemEntry): LiveChannelTarget | CatalogItemTarget {
  return item.target as LiveChannelTarget | CatalogItemTarget;
}

function sameInputs(a: unknown[], b: unknown[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

// Playlist conventions for adult entries: `adult="1"` or a `parent-code`.
function isAdultChannel(channel: Channel): boolean {
  const attributes = channel.sourceAttributes;
  return !!attributes && (attributes.adult === '1' || !!attributes['parent-code']);
}

export class ParentalControls {
  readonly focusScope: FocusScope;
  private readonly accountMenuScope: FocusScope;
  private nav: SpatialNav;
  // Only a key moves the current group; the pointer only highlights a row.
  private via: Via = 'key';
  // The pointer left the focused control: the next key only shows it again.
  private concealed = false;
  private sources: SourceEntry[] = [];
  private groups: GroupEntry[] = [];
  private items: ItemEntry[] = [];
  private sourceIndex = 0;
  private kind: SourceKind = 'live';
  private liveKey = '';
  private switcher: AccountSwitcher | null = null;
  private opened = false;
  // The avatar switched accounts here; its live groups wait for the reload.
  private accountLoading = false;
  // Only the latest switch's reload ends the wait.
  private switchSeq = 0;
  // Which column the color keys act on; it survives the pointer moving onto the legend.
  private focusArea: 'group' | 'item' = 'group';
  // The current group survives focus leaving the column (Magic Remote pointer
  // on the legend), so the blue key and the item column always have a target.
  private groupIndex = -1;
  private groupsLoading = false;
  private itemsLoading = false;
  private itemsGroupKey: string | null = null;
  private itemsLoad: Promise<void> | null = null;
  private itemsTimer: ReturnType<typeof setTimeout> | null = null;
  private itemsController: AbortController | null = null;
  private requestController: AbortController | null = null;
  // Item rule key -> owning group keys, so "Mixed" holds for every group, not
  // only the one whose items are loaded.
  private memberGroups = new Map<string, string[]>();
  private memberGroupsRevision = 0;
  private groupSummaryCache: (Pick<RuleSummary, 'lockedGroups' | 'suggestions'> & { inputs: unknown[] }) | null = null;
  private mixedCache: { inputs: unknown[]; mixedGroups: Set<string> } | null = null;
  private readonly ruledItems = new Map<string, ItemEntry>();
  private exceptionCache: { inputs: unknown[]; exceptions: number } | null = null;
  private lockedCounts = new WeakMap<ItemEntry[], { revision: number; locked: number }>();
  private readonly groupsByKey = new Map<string, GroupEntry>();
  private tab: 'rules' | 'options' = 'rules';
  private readonly confirmationPrompt = new ConfirmationPrompt('prompt.parental');
  private readonly review = new SuggestionReview('prompt.parental-review');
  // `stopped`: the parent stopped it, so finished batches still count.
  private aiRun: { controller: AbortController; stopped: boolean } | null = null;
  private aiEligibleCache: { inputs: unknown[]; any: boolean } | null = null;
  // Batches done and total while Find with AI runs.
  private aiProgress: { done: number; total: number } | null = null;
  // Read once per opening: AI settings can't change while the manager shows.
  private aiReady = false;
  private readonly groupVirtualizer = new VirtualList({
    itemSize: ROW_STRIDE,
    overscan: LIST_OVERSCAN,
    fallbackViewportSize: FALLBACK_LIST_HEIGHT,
  });
  private readonly itemVirtualizer = new VirtualList({
    itemSize: ROW_STRIDE,
    overscan: LIST_OVERSCAN,
    fallbackViewportSize: FALLBACK_LIST_HEIGHT,
  });
  private readonly scrollGuard = new VirtualScrollGuard();
  private scrollFrame: number | null = null;

  constructor(
    private container: HTMLElement,
    private onBack: () => void,
    private onChangePin: (done: () => void) => void = () => {},
    private onCreatePin: (done: () => void) => void = () => {},
    private onSwitchAccount: (accountId: string) => Promise<void> = () => Promise.resolve(),
  ) {
    this.nav = new SpatialNav(container, el => this.onFocusChange(el), { follow: false });
    this.focusScope = Focus.register({
      id: 'view.parental-controls',
      root: container,
      defaultKey: () => this.defaultKey(),
      resolve: key => this.resolveKey(key),
      // A row a wheel scroll unmounted is still focused; a key brings it back.
      has: key => this.rowOf(key) !== null,
      reveal: key => this.revealRow(key),
    });
    this.accountMenuScope = Focus.register({
      id: 'parental.account_menu',
      root: () => this.container.querySelector<HTMLElement>('.parental-account-slot'),
      restrict: 'self-only',
      tier: Tier.overlay,
      onAction: action => this.handleAction(action),
    });
    // Pointer hover only highlights a control; it must not change the current
    // group, or reaching the footer hints would select every row it crosses.
    this.container.addEventListener('nav:hover', (event: Event) => {
      const el = event.target as HTMLElement;
      if (el.hasAttribute('data-focusable')) this.pick(el, 'pointer');
    });
    this.container.addEventListener('nav:unhover', (event: Event) => {
      if (event.target !== this.focusedElement()) return;
      this.concealed = true;
      this.focusScope.conceal();
      Focus.flush();
    });
    this.container.setAttribute('data-self-activate', '');
    this.container.addEventListener('click', (event: MouseEvent) => {
      const clicked = event.target as HTMLElement;
      // The account switcher handles its own slot, and a click elsewhere
      // only dismisses its open menu.
      if (this.switcher?.menuOpen) return;
      if (clicked.closest('.parental-account-slot')) {
        // Runs before the switcher's own listener opens the menu.
        if (clicked.closest('.account-avatar')) this.hideAvatarRing();
        return;
      }
      const target = clicked.closest<HTMLElement>('[data-focusable]');
      if (!target) return;
      const group = target.dataset.parentalGroup;
      const selecting = group !== undefined && Number(group) !== this.groupIndex;
      // A click is a deliberate choice, so its items load without the D-pad debounce.
      if (selecting) this.setCurrentGroup(Number(group), true);
      this.pick(target, 'pointer');
      if (!selecting) this.activate(target);
    });
    this.container.addEventListener('scroll', (event: Event) => {
      const list = event.target;
      if (!(list instanceof HTMLElement)) return;
      const kind = list.dataset.parentalList;
      if (kind !== 'group' && kind !== 'item') return;
      const virtualizer = this.virtualizer(kind);
      const offset = this.scrollGuard.readUserOffset(list, 'vertical');
      if (offset === null || Math.abs(offset - virtualizer.scrollOffset) < 1) return;
      virtualizer.setScrollOffset(offset);
      if (this.scrollFrame !== null) return;
      this.scrollFrame = requestAnimationFrame(() => {
        this.scrollFrame = null;
        this.render();
      });
    }, true);
  }

  open(): void {
    ParentalControlService.setRevealAll(true);
    this.aiReady = LlmService.isReady(PARENTAL_AI_FEATURE);
    // Channels hidden by customization can be shown again from Settings, so
    // they must be reviewed and adopted too.
    PlaylistService.setIncludeHidden(true);
    this.requestController?.abort();
    this.opened = true;
    this.accountLoading = false;
    this.switchSeq++;
    this.adoptSources();
    this.switcher?.closeMenu();
    this.focusArea = 'group';
    this.tab = 'rules';
    this.nav.focused = null;
    this.concealed = false;
    this.focusScope.focus(null, 'resume');
    this.groups = [];
    this.resetItems();
    const index = this.sourceIndexFor(this.kind);
    this.render();
    if (index >= 0) void this.selectSource(index, true);
  }

  dismissPrompt(): void {
    this.confirmationPrompt.hide();
    this.review.hide();
    this.switcher?.closeMenu();
  }

  // Leaving stops catalog loads so they neither render nor take focus later.
  close(): void {
    log.info('Parental manager closed', 'event=parental.manager.closed',
      `loading=${String(this.requestController !== null)}`);
    PlaylistService.setIncludeHidden(false);
    this.opened = false;
    this.accountLoading = false;
    this.switchSeq++;
    this.dismissPrompt();
    this.requestController?.abort();
    this.requestController = null;
    this.cancelAi();
    this.resetItems();
  }

  handleAction(action: Action): void {
    if (this.confirmationPrompt.visible) {
      this.confirmationPrompt.handleAction(action);
      return;
    }
    if (this.review.visible) {
      this.review.handleAction(action);
      return;
    }
    if (this.switcher?.menuOpen) {
      if (action === 'yellow') this.switcher.closeMenu();
      else this.switcher.handleAction(action);
      return;
    }
    if (action === 'back' || action === 'yellow') {
      this.onBack();
      return;
    }
    if (isFocusMove(action) || action === 'select') {
      this.via = 'key';
      // A row scrolled out of the DOM comes back first, so the key acts on it.
      this.syncNav();
      // After the pointer left, the first key only shows where focus is.
      if (this.concealed && this.nav.focused) {
        this.concealed = false;
        this.focusScope.focus(this.focusScope.focusKey, 'key');
        Focus.flush();
        return;
      }
    }
    if (action === 'left' || action === 'right') {
      if (!this.hopColumn(action)) this.nav.move(action);
      return;
    }
    if (action === 'up' || action === 'down') {
      if (!this.moveInList(action === 'up' ? -1 : 1)) this.nav.move(action);
      return;
    }
    if (action === 'select') {
      if (this.nav.focused) this.activate(this.nav.focused);
      return;
    }
    if (this.tab !== 'rules') return;
    if (action === 'red' || action === 'green') {
      this.colorAction(action);
      return;
    }
    if (action === 'blue' && this.ruleSummary().exceptions) {
      void this.clearCurrentExceptions();
    }
  }

  private showTab(tab: 'rules' | 'options'): void {
    if (this.tab === tab) return;
    this.tab = tab;
    this.render();
    this.focusKey(`parental-tab:${tab}`);
  }

  private confirmRemoveAll(): void {
    this.confirmationPrompt.show({
      title: t('parental.removeAllTitle'),
      message: t('parental.removeAllMessage'),
      confirmLabel: t('parental.removeAll'),
      cancelLabel: t('common.cancel'),
      onConfirm: () => {
        // A run still going would write its verdicts back.
        this.cancelAi();
        ParentalControlService.clearRules();
        showToast(t('parental.allRemoved'));
        this.render();
        this.focusKey('parental-remove-all');
      },
      onCancel: () => this.focusKey('parental-remove-all'),
    });
  }

  private commitOption(el: HTMLElement, toggle: string): void {
    const value = el.dataset.value ?? '';
    if (toggle === 'parental-conceal') {
      ParentalControlService.setConcealMode(value === 'hide-locked' ? 'hide-locked' : 'show-locked');
    } else {
      ParentalControlService.setUnlockDuration(value as ParentalUnlockDuration);
    }
    this.render();
    this.focusKey(el.dataset.key ?? '');
  }

  // Every M3U playlist, and of the enabled Xtream accounts only the
  // avatar's: the others aren't loaded, and the avatar switches to them.
  // A disabled one lists like a disabled playlist.
  private buildSources(): SourceEntry[] {
    const sources: SourceEntry[] = [];
    const playlists = StorageService.getPlaylists();
    const selected = selectedXtreamAccount(playlists, StorageService.getSelectedXtreamAccountId());
    for (const account of playlists) {
      if (isEnabledXtreamAccount(account) && account !== selected) continue;
      sources.push({
        key: `live:${account.id}`,
        kind: 'live',
        account,
      });
      if (account === selected) {
        sources.push({ key: `vod:${account.id}`, kind: 'vod', account });
        sources.push({ key: `series:${account.id}`, kind: 'series', account });
      }
    }
    return sources;
  }

  private adoptSources(): void {
    this.sources = this.buildSources();
    for (const source of this.sources) {
      if (source.kind === 'live') this.adoptLiveSource(source.account);
    }
  }

  // A wholly loaded playlist only: adopting one with groups yet to arrive
  // would unlock them.
  private adoptLiveSource(
    account: PlaylistEntry,
    groups: Array<LiveGroupTarget | CatalogCategoryTarget> = this.liveGroupTargets(account.id),
  ): void {
    if (!groups.length || !isSourceEnabled(account) || !PlaylistService.complete
        || PlaylistService.hasFailedSource([account.id])) return;
    ParentalControlService.adoptSource('live', account.id, groups);
  }

  private liveGroupTargets(playlistId: string): LiveGroupTarget[] {
    return PlaylistService.getGroupsForPlaylist(playlistId).map(name => ({
      kind: 'live-group',
      playlistId,
      groupKey: PlaylistService.getGroupKeyForDisplay(name),
    }));
  }

  private sourceIndexFor(kind: SourceKind): number {
    const key = kind === 'live' ? this.liveKey : `${kind}:${this.currentAccount()?.id ?? ''}`;
    const index = this.sources.findIndex(source => source.key === key);
    if (index >= 0) return index;
    return this.sources.findIndex(source => source.kind === 'live');
  }

  private selectKind(kind: SourceKind): void {
    if (kind === this.kind) return;
    const index = this.sourceIndexFor(kind);
    if (index >= 0) void this.selectSource(index);
  }

  // The avatar here is the app's own: Live, the guide, and the catalogs
  // switch with it, and the manager shows the new account once it loads.
  private selectAccount(id: string): void {
    const previous = this.currentAccount()?.id;
    if (id === previous) return;
    const shownLive = this.sources[this.sourceIndex]?.kind === 'live'
      && this.sources[this.sourceIndex].account.id === previous;
    this.accountLoading = true;
    const seq = ++this.switchSeq;
    const loaded = this.onSwitchAccount(id);
    this.sources = this.buildSources();
    const index = shownLive
      ? this.sources.findIndex(source => source.key === `live:${id}`)
      : this.sourceIndexFor(this.kind);
    if (index >= 0) void this.selectSource(index);
    else this.render();
    // A superseded switch resolves early, while a later one still loads.
    void loaded.then(() => {
      if (!this.opened || seq !== this.switchSeq) return;
      this.accountLoading = false;
      this.adoptSources();
      this.refreshChannels();
    });
  }

  // A load that finished while this view was open brings the groups it
  // lacked, and adopts the sources it completed.
  refreshChannels(uploadsChanged = false): void {
    if (this.accountLoading) return;
    if (uploadsChanged) {
      const previous = this.sources[this.sourceIndex]?.key;
      const group = this.groups[this.groupIndex]?.key;
      const focus = this.focusScope.focusKey;
      this.adoptSources();
      this.sourceIndex = this.sourceIndexFor(this.kind);
      const source = this.sources[this.sourceIndex];
      if (source?.key !== previous) this.cancelAi();
      if (!source) {
        this.requestController?.abort();
        this.groups = [];
        this.resetItems();
        this.render();
        this.restoreSelection(focus);
      } else if (source.kind === 'live') {
        void this.selectSource(this.sourceIndex, false, { group, focus });
      }
      return;
    }
    for (const source of this.sources) {
      if (source.kind === 'live') this.adoptLiveSource(source.account);
    }
    if (this.sources[this.sourceIndex]?.kind !== 'live') return;
    void this.selectSource(this.sourceIndex);
  }

  private restoreSelection(focus: string | null): void {
    if (focus) this.revealRow(focus);
    const key = focus && this.findKey(focus) ? focus : this.defaultKey();
    if (key !== focus && this.focusArea === 'item') {
      this.focusArea = 'group';
      this.render();
    }
    this.focusScope.track(key);
    this.syncNav();
  }

  private async selectSource(
    index: number, focusGroups = false, restore?: { group?: string; focus: string | null },
  ): Promise<void> {
    const source = this.sources[index];
    if (!source) return;
    this.requestController?.abort();
    // A reload of the shown source keeps a running check; its results key by group.
    if (this.sources[this.sourceIndex]?.key !== source.key) this.cancelAi();
    const controller = new AbortController();
    this.requestController = controller;
    this.sourceIndex = index;
    this.kind = source.kind;
    if (source.kind === 'live') this.liveKey = source.key;
    this.groups = [];
    this.groupVirtualizer.setScrollOffset(0);
    this.memberGroups = new Map();
    this.groupsByKey.clear();
    this.ruledItems.clear();
    this.memberGroupsRevision++;
    this.resetItems();
    this.groupsLoading = true;
    this.render();
    if (source.kind === 'live' && this.accountLoading && source.account === this.currentAccount()) return;
    try {
      if (source.kind === 'live') {
        const hasRules = ParentalControlService.hasItemRules();
        this.groups = PlaylistService.getGroupsForPlaylist(source.account.id).map(name => {
          const groupKey = PlaylistService.getGroupKeyForDisplay(name);
          const channels = PlaylistService.getByGroup(`source:${name}`, source.account.id);
          const key = `live:${source.account.id}:${groupKey}`;
          const members = this.liveItems(channels);
          const target: LiveGroupTarget = { kind: 'live-group', playlistId: source.account.id, groupKey };
          const group = {
            key,
            name: groupDisplayLabel(name),
            count: members.length,
            suggested: isAdultGroupName(name) || channels.some(isAdultChannel),
            target,
            members,
          };
          if (hasRules) {
            for (const member of members) {
              if (ParentalControlService.itemRuleByKey(ruleKey(member))) this.recordMember(member, group);
            }
          }
          return group;
        });
        this.adoptLiveSource(source.account, this.groupTargets());
      } else {
        const categories = source.kind === 'vod'
          ? await loadVodCategories(source.account, controller.signal)
          : await loadSeriesCategories(source.account, controller.signal);
        if (controller.signal.aborted) return;
        this.groups = categories.map(category => this.catalogGroup(source, category));
        if (this.groups.length) {
          ParentalControlService.adoptSource(source.kind, source.account.id, this.groupTargets());
        }
        void this.mapCatalogMembers(source, controller.signal);
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        log.error('Parental category load failed', 'event=parental.manager.load.failed',
          'stage=groups', `source=${source.key}`, err);
      }
    } finally {
      if (!controller.signal.aborted) {
        log.info('Parental source opened', 'event=parental.manager.source',
          `source=${source.key}`, `enabled=${String(isSourceEnabled(source.account))}`,
          `groups=${this.groups.length}`,
          `approved=${String(ParentalControlService.sourceApproved(source.kind, source.account.id))}`);
        this.groupsLoading = false;
        if (this.groups.length) {
          this.groupIndex = restore ? Math.max(0, this.groups.findIndex(g => g.key === restore.group)) : 0;
          if (restore) this.groupVirtualizer.ensureVisible(this.groupIndex, this.listViewport('group'));
          void this.loadItems(this.groupIndex);
        }
        this.render();
        if (restore) this.restoreSelection(restore.focus);
        if (focusGroups) this.focusColumn('group');
      }
    }
  }

  // The worker returns group hints, not the entire catalog or any title text.
  private async mapCatalogMembers(source: SourceEntry, signal: AbortSignal): Promise<void> {
    const kind = source.kind === 'vod' ? 'vod-item' : 'series-item';
    const accountId = source.account.id;
    const prefix = parentalTargetKey({ kind, accountId, itemId: '' });
    const ids = ParentalControlService.itemRuleEntries()
      .filter(([key]) => key.startsWith(prefix))
      .map(([key]) => decodeURIComponent(key.slice(prefix.length)));
    if (!this.groups.length) return;
    try {
      const summary = await loadCatalogMemberships(
        source.account, source.kind === 'vod' ? 'vod' : 'series', ids, signal, ids.length > 0,
      );
      if (!summary || signal.aborted) return;
      if (!summary.members.size && !summary.adultCategories.length) return;
      if (summary.members.size) this.indexGroups();
      this.suggestCategories(new Set(summary.adultCategories));
      for (const [itemId, categoryIds] of summary.members) {
        const key = parentalTargetKey({ kind, accountId, itemId });
        if (!this.memberGroups.has(key) || categoryIds.length > 1) {
          this.setMemberGroups(key, categoryIds.map(id => `${source.kind}:${accountId}:${id}`));
        }
      }
      this.render();
    } catch (err) {
      if (!signal.aborted) {
        log.error('Parental catalog mapping failed', 'event=parental.manager.load.failed',
          'stage=mapping', `source=${source.key}`, err);
      }
    }
  }

  private catalogGroup(
    source: SourceEntry,
    category: VodCategory | SeriesCategory,
  ): GroupEntry {
    const target: CatalogCategoryTarget = {
      kind: source.kind === 'vod' ? 'vod-category' : 'series-category',
      accountId: source.account.id,
      categoryId: category.id,
    };
    return {
      key: `${source.kind}:${source.account.id}:${category.id}`,
      name: category.name,
      count: null,
      suggested: !!category.isAdult || isAdultGroupName(category.name),
      target,
      members: null,
    };
  }

  private suggestCategories(ids: Set<string>): void {
    if (!ids.size) return;
    for (const group of this.groups) {
      if (group.target.kind !== 'live-group' && ids.has(group.target.categoryId)) group.suggested = true;
    }
    this.groupSummaryCache = null;
  }

  private resetItems(): void {
    if (this.itemsTimer) clearTimeout(this.itemsTimer);
    this.itemsTimer = null;
    this.itemsController?.abort();
    this.itemsController = null;
    this.itemsLoad = null;
    this.itemsGroupKey = null;
    this.itemsLoading = false;
    this.groupIndex = -1;
    this.items = [];
    this.itemVirtualizer.setScrollOffset(0);
  }

  private onFocusChange(el: HTMLElement | null): void {
    if (!el) return;
    const data = el.dataset;
    const area = data.parentalItem !== undefined ? 'item'
      : data.parentalGroup !== undefined || data.parentalSuggest !== undefined
        || data.parentalAi !== undefined || data.parentalSource !== undefined ? 'group' : null;
    const areaChanged = area !== null && area !== this.focusArea;
    if (area) this.focusArea = area;
    const index = this.via === 'key' ? data.parentalGroup : undefined;
    const rendered = index !== undefined && this.setCurrentGroup(Number(index));
    if (areaChanged && !rendered) this.render();
    const key = this.keyOf(el);
    // Only the owner of the keys shows its focus; otherwise it is noted for
    // when the keys come back.
    if (Focus.owner() !== this.focusScope) {
      this.focusScope.track(key);
      return;
    }
    this.concealed = false;
    this.focusScope.focus(key, this.via);
    Focus.flush();
  }

  private pick(el: HTMLElement, via: Via): void {
    this.via = via;
    try {
      this.nav.focus(el);
    } finally {
      this.via = 'key';
    }
  }

  // A category and a title can share an id, so row keys name their list.
  private keyOf(el: HTMLElement): string | null {
    const key = el.dataset.key;
    if (key === undefined) return el.classList.contains('source-toggle') ? ENABLED_KEY : null;
    if (el.dataset.parentalGroup !== undefined) return rowKey('group', key);
    return el.dataset.parentalItem !== undefined ? rowKey('item', key) : key;
  }

  // The focusable element a key names; the account slot stands for its avatar.
  private findKey(key: string): HTMLElement | null {
    if (key === ENABLED_KEY) return this.container.querySelector<HTMLElement>('.source-toggle');
    const row = /^(group|item)\|(.*)$/.exec(key);
    const selector = row ? `[data-parental-${row[1]}]` : '[data-key]';
    const name = row ? row[2] : key;
    for (const el of Array.from(this.container.querySelectorAll<HTMLElement>(selector))) {
      if (el.dataset.key === name) return el.hasAttribute('data-focusable') ? el : null;
    }
    return null;
  }

  private resolveKey(key: string): HTMLElement | null {
    const el = this.findKey(key);
    if (el?.dataset.parentalAvatar === undefined) return el;
    return el.querySelector<HTMLElement>('.account-avatar');
  }

  // Hidden before the menu renders: hiding clears every ring in the view,
  // the menu's own highlight included.
  private hideAvatarRing(): void {
    this.focusScope.conceal();
    Focus.flush();
  }

  private focusedElement(): HTMLElement | null {
    const key = this.focusScope.focusKey;
    return key !== null ? this.findKey(key) : null;
  }

  private defaultKey(): string | null {
    if (this.tab === 'rules') {
      const group = this.groups[this.groupIndex] ?? this.groups[0];
      if (group && this.findKey(rowKey('group', group.key))) return rowKey('group', group.key);
    }
    return `parental-tab:${this.tab}`;
  }

  // The list and index of a row key, mounted or not.
  private rowOf(key: string): { kind: ListKind; index: number } | null {
    const row = /^(group|item)\|(.*)$/.exec(key);
    if (!row || this.tab !== 'rules') return null;
    const kind = row[1] as ListKind;
    const index = (kind === 'group' ? this.groups : this.items).findIndex(entry => entry.key === row[2]);
    return index >= 0 ? { kind, index } : null;
  }

  private revealRow(key: string): boolean {
    const row = this.rowOf(key);
    if (!row || !this.virtualizer(row.kind).ensureVisible(row.index, this.listViewport(row.kind))) {
      return false;
    }
    this.render();
    return true;
  }

  // Points the nav at the focused control, mounting a row scrolled out of the DOM.
  private syncNav(): void {
    const key = this.focusScope.focusKey;
    if (key === null) return;
    let el = this.findKey(key);
    const row = el ? null : this.rowOf(key);
    if (row) {
      this.virtualizer(row.kind).ensureVisible(row.index, this.listViewport(row.kind));
      this.render();
      el = this.findKey(key);
    }
    if (el) this.nav.focused = el;
  }

  private setCurrentGroup(index: number, immediate = false): boolean {
    const group = this.groups[index];
    if (!group || index === this.groupIndex) return false;
    this.groupIndex = index;
    this.itemsController?.abort();
    this.itemsLoad = null;
    this.itemsGroupKey = null;
    this.items = [];
    this.itemVirtualizer.setScrollOffset(0);
    this.itemsLoading = true;
    if (immediate) {
      void this.loadItems(index);
      return true;
    }
    this.render();
    if (this.itemsTimer) clearTimeout(this.itemsTimer);
    // Debounced so scrolling through catalog categories doesn't fetch each one.
    this.itemsTimer = setTimeout(() => {
      this.itemsTimer = null;
      void this.loadItems(index);
    }, CONFIG.PARENTAL_ITEMS_DELAY_MS);
    return true;
  }

  private loadItems(index: number): Promise<void> {
    const source = this.sources[this.sourceIndex];
    const group = this.groups[index];
    if (!source || !group) return Promise.resolve();
    if (this.itemsTimer) clearTimeout(this.itemsTimer);
    this.itemsTimer = null;
    if (this.itemsGroupKey === group.key && this.itemsLoad) return this.itemsLoad;
    this.itemsController?.abort();
    const controller = new AbortController();
    this.itemsController = controller;
    this.itemsGroupKey = group.key;
    this.items = [];
    this.ruledItems.clear();
    this.itemVirtualizer.setScrollOffset(0);
    this.itemsLoading = true;
    this.render();
    const startedAt = Date.now();
    this.itemsLoad = (async () => {
      try {
        let items: ItemEntry[];
        if (source.kind === 'live') {
          const target = group.target as LiveGroupTarget;
          const display = PlaylistService.getGroupsForPlaylist(source.account.id)
            .find(name => PlaylistService.getGroupKeyForDisplay(name) === target.groupKey);
          const channels = display
            ? PlaylistService.getByGroup(`source:${display}`, source.account.id)
            : [];
          items = this.liveItems(channels);
        } else {
          const categoryId = (group.target as CatalogCategoryTarget).categoryId;
          const rows = source.kind === 'vod'
            ? await loadVodStreams(source.account, categoryId, controller.signal)
            : await loadSeries(source.account, categoryId, controller.signal);
          if (controller.signal.aborted) return;
          const adult = new Set<string>();
          const memberships = new Map<string, string[]>();
          items = rows.map(row => {
            if (row.isAdult) {
              adult.add(categoryId);
              for (const id of catalogCategoryIds(row)) adult.add(id);
            }
            const item = 'streamId' in row ? this.vodItem(row) : this.seriesItem(row);
            if (row.categoryIds?.length || (row.categoryId && row.categoryId !== categoryId)) {
              const ids = catalogCategoryIds(row);
              const categories = ids.includes(categoryId) ? ids : [...ids, categoryId];
              memberships.set('streamId' in row ? row.streamId : row.seriesId, categories);
              item.parents = categories.map(id => ({
                kind: source.kind === 'vod' ? 'vod-category' : 'series-category',
                accountId: source.account.id, categoryId: id,
              }));
              this.recordMember(item, group);
            }
            return item;
          });
          this.suggestCategories(adult);
          StorageService.rememberCatalogMemberships(source.account.id, source.kind, memberships);
        }
        if (!controller.signal.aborted) {
          log.info('Parental items loaded', 'event=parental.manager.items',
            `source=${source.key}`, `items=${items.length}`,
            `elapsedMs=${Date.now() - startedAt}`);
          this.items = items;
          // Only ruled items feed the summaries; a rule set later maps its item then.
          if (ParentalControlService.hasItemRules()) {
            for (const item of items) {
              const key = ruleKey(item);
              if (ParentalControlService.itemRuleByKey(key)) {
                this.ruledItems.set(key, item);
                this.recordMember(item, group);
              }
            }
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          log.error('Parental item load failed', 'event=parental.manager.load.failed',
            'stage=items', `source=${source.key}`, `group=${group.key}`, err);
        }
      } finally {
        if (!controller.signal.aborted) {
          this.itemsLoading = false;
          this.render();
        }
      }
    })();
    return this.itemsLoad;
  }

  // Rules key a channel by channelKey, which token-only copies share: one row
  // per key, or the duplicate data-key breaks morph and focus.
  private liveItems(channels: Channel[]): ItemEntry[] {
    const seen = new Set<string>();
    const items: ItemEntry[] = [];
    for (const channel of channels) {
      const item = this.liveItem(channel);
      if (seen.has(item.key)) continue;
      seen.add(item.key);
      items.push(item);
    }
    return items;
  }

  private liveItem(channel: Channel): ItemEntry {
    const key = channelKey(channel);
    const target: LiveChannelTarget = { kind: 'live-channel', channelKey: key };
    return {
      key: `live:${key}`,
      name: channel.name,
      target,
      parents: liveParentalRequest(channel).parents,
    };
  }

  private vodItem(item: VodItem): ItemEntry {
    const target: CatalogItemTarget = { kind: 'vod-item', accountId: item.accountId, itemId: item.streamId };
    return {
      key: `vod:${item.accountId}:${item.streamId}`,
      name: item.name,
      target,
    };
  }

  private seriesItem(item: SeriesItem): ItemEntry {
    const target: CatalogItemTarget = { kind: 'series-item', accountId: item.accountId, itemId: item.seriesId };
    return {
      key: `series:${item.accountId}:${item.seriesId}`,
      name: item.name,
      target,
    };
  }

  private activate(el: HTMLElement): void {
    if (el.dataset.parentalBack !== undefined) {
      this.onBack();
      return;
    }
    const color = el.dataset.parentalAction;
    if (color === 'red' || color === 'green') {
      this.colorAction(color);
      return;
    }
    if (el.dataset.parentalAvatar !== undefined) {
      this.hideAvatarRing();
      this.switcher?.openMenu();
      return;
    }
    const toggle = el.closest('.toggle-group')?.id;
    const kind = el.dataset.value;
    if (toggle === 'parental-kind' && (kind === 'live' || kind === 'vod' || kind === 'series')) {
      this.selectKind(kind);
      return;
    }
    if (el.dataset.parentalAction === 'blue') {
      void this.clearCurrentExceptions();
      return;
    }
    if (el.dataset.parentalSuggest !== undefined) {
      this.openReview();
      return;
    }
    if (el.dataset.parentalAi !== undefined) {
      if (this.aiRun) this.stopAi();
      else this.findWithAi();
      return;
    }
    if (el.dataset.parentalChangePin !== undefined) {
      this.onChangePin(() => {
        showToast(t('parental.pinChanged'));
        this.focusKey('parental-change-pin');
      });
      return;
    }
    const tab = el.dataset.parentalTab;
    if (tab === 'rules' || tab === 'options') {
      this.showTab(tab);
      return;
    }
    if (toggle === 'parental-conceal' || toggle === 'parental-duration') {
      this.commitOption(el, toggle);
      return;
    }
    if (el.dataset.parentalRemoveAll !== undefined) {
      this.confirmRemoveAll();
      return;
    }
    if (el.classList.contains('source-toggle')) {
      const refresh = () => {
        this.render();
        this.focusSelector('.source-toggle');
      };
      if (ParentalControlService.enabled) {
        ParentalControlService.disable();
        refresh();
      } else {
        this.onCreatePin(refresh);
      }
      return;
    }
    const sourceIndex = el.dataset.parentalSource;
    if (sourceIndex !== undefined) {
      void this.selectSource(Number(sourceIndex));
      return;
    }
    const groupIndex = el.dataset.parentalGroup;
    if (groupIndex !== undefined) {
      const group = this.groups[Number(groupIndex)];
      if (!group) return;
      ParentalControlService.setGroupProtected(groupTarget(group), !this.isGroupLocked(group));
      this.render();
      return;
    }
    const itemIndex = el.dataset.parentalItem;
    if (itemIndex !== undefined) {
      const item = this.items[Number(itemIndex)];
      const group = this.groups[this.groupIndex];
      if (!item || !group) return;
      ParentalControlService.setItemLocked(
        itemTarget(item),
        this.itemParents(item, group),
        !this.isItemLocked(item, group),
      );
      this.recordMember(item, group);
      if (ParentalControlService.itemRuleByKey(ruleKey(item))) this.ruledItems.set(ruleKey(item), item);
      else this.ruledItems.delete(ruleKey(item));
      this.render();
      // A keyed morph keeps the row; a late refocus would undo keys pressed since.
      const key = rowKey('item', item.key);
      if (!this.nav.focused || this.keyOf(this.nav.focused) !== key) this.focusKey(key);
      return;
    }
  }

  private colorAction(color: 'red' | 'green'): void {
    if (this.focusArea === 'item' && this.groups[this.groupIndex]) {
      void this.setCurrentGroupContents(color === 'red');
    } else if (color === 'red') {
      this.protectAllGroups();
    } else {
      this.unlockAllGroups();
    }
  }

  // Locks or unlocks the whole group and drops its exceptions.
  private async setCurrentGroupContents(locked: boolean): Promise<void> {
    const group = this.groups[this.groupIndex];
    if (!group) return;
    await this.loadItems(this.groupIndex);
    if (this.groups[this.groupIndex]?.key !== group.key) return;
    ParentalControlService.setGroupProtected(groupTarget(group), locked);
    ParentalControlService.clearItemRules(this.items.map(itemTarget));
    this.render();
  }

  private groupTargets(): Array<LiveGroupTarget | CatalogCategoryTarget> {
    return this.groups.map(groupTarget);
  }

  private protectAllGroups(): void {
    if (!this.groups.length) return;
    ParentalControlService.setGroupsProtected(this.groupTargets(), true);
    this.render();
  }

  private unlockAllGroups(): void {
    const source = this.sources[this.sourceIndex];
    if (!source || !this.groups.length) return;
    const channelKeys = source.kind === 'live'
      ? PlaylistService.getByGroup('builtin:all', source.account.id).map(channelKey)
      : [];
    ParentalControlService.clearSourceRules(source.kind, source.account.id, channelKeys);
    this.render();
  }

  private recordMember(item: ItemEntry, group: GroupEntry): void {
    this.groupsByKey.set(group.key, group);
    if (item.parents && group.target.kind !== 'live-group') this.indexGroups();
    const keys = item.parents && group.target.kind !== 'live-group'
      ? item.parents.map(parent => parent.kind === 'live-group' ? group.key
        : `${parent.kind === 'vod-category' ? 'vod' : 'series'}:${parent.accountId}:${parent.categoryId}`)
      : [group.key];
    this.setMemberGroups(ruleKey(item), keys);
  }

  private indexGroups(): void {
    if (this.groupsByKey.size === this.groups.length) return;
    for (const group of this.groups) this.groupsByKey.set(group.key, group);
  }

  private setMemberGroups(itemKey: string, groupKeys: string[]): void {
    const previous = this.memberGroups.get(itemKey);
    if (previous && (previous.length > 1 || groupKeys.length > 1)) {
      groupKeys = Array.from(new Set([...previous, ...groupKeys]));
    }
    if (previous && sameInputs(previous, groupKeys)) return;
    this.memberGroups.set(itemKey, groupKeys);
    if (previous || groupKeys.length > 1 || ParentalControlService.itemRuleByKey(itemKey)) {
      this.memberGroupsRevision++;
    }
  }

  private pendingSuggestions(): GroupEntry[] {
    return this.ruleSummary().suggestions;
  }

  // Each pass is O(groups) or O(items); at catalog scale that would dominate
  // every key press, so each reruns only when its own inputs change.
  private ruleSummary(): RuleSummary {
    const revision = ParentalControlService.rulesRevision;
    const groupInputs: unknown[] = [
      this.groups, ParentalControlService.groupRules, ParentalControlService.suggestionsRevision,
    ];
    let groups = this.groupSummaryCache;
    if (!groups || !sameInputs(groups.inputs, groupInputs)) {
      let lockedGroups = 0;
      const suggestions: GroupEntry[] = [];
      // Keep rule keys lazy on a fresh account, even for a large catalog.
      const hasLocks = ParentalControlService.groupRuleKeys().length > 0;
      const hasAi = ParentalControlService.hasAiSuggestions();
      for (const group of this.groups) {
        if (hasLocks && this.isGroupLocked(group)) lockedGroups++;
        else if ((group.suggested || hasAi) && this.suggestedFor(group)) suggestions.push(group);
      }
      groups = { inputs: groupInputs, lockedGroups, suggestions };
      this.groupSummaryCache = groups;
    }
    const mixedInputs = [this.groups, this.memberGroupsRevision, revision];
    if (!this.mixedCache || !sameInputs(this.mixedCache.inputs, mixedInputs)) {
      this.mixedCache = { inputs: mixedInputs, mixedGroups: this.computeMixedGroups() };
    }
    const currentGroup = this.groups[this.groupIndex];
    const itemInputs: unknown[] = [this.items, currentGroup, this.itemsLoading, revision, this.memberGroupsRevision];
    let items = this.exceptionCache;
    if (!items || !sameInputs(items.inputs, itemInputs)) {
      items = { inputs: itemInputs, exceptions: this.countExceptions(currentGroup) };
      this.exceptionCache = items;
    }
    return { ...groups, mixedGroups: this.mixedCache.mixedGroups, exceptions: items.exceptions };
  }

  private countExceptions(group: GroupEntry | undefined): number {
    if (!group || this.itemsLoading) return 0;
    if (!ParentalControlService.hasItemRules()) return 0;
    let count = 0;
    for (const item of this.ruledItems.values()) if (this.hasItemException(item, group)) count++;
    return count;
  }

  private hasItemException(item: ItemEntry, group: GroupEntry): boolean {
    const rule = ParentalControlService.itemRuleByKey(ruleKey(item));
    return !!rule && (rule === 'protect') !== ParentalControlService.parentsLocked(this.itemParents(item, group));
  }

  // Rules or the AI flagged the group, and the parent hasn't dismissed it.
  private suggestedFor(group: GroupEntry): boolean {
    const key = ruleKey(group);
    if (ParentalControlService.suggestionDismissed(key)) return false;
    return group.suggested || ParentalControlService.aiSuggestion(key) !== null;
  }

  private reviewItem(group: GroupEntry): ReviewItem {
    const verdict: ParentalAiVerdict | null = group.suggested
      ? null
      : ParentalControlService.aiSuggestion(ruleKey(group));
    if (!verdict) {
      return {
        key: ruleKey(group),
        title: group.name,
        tags: [{ label: t('parental.adult'), tone: 'warning' }],
        high: true,
        section: t('parental.builtInSection'),
      };
    }
    const high = verdict === 'adult-high' || verdict === 'mature-high';
    return {
      key: ruleKey(group),
      title: group.name,
      tags: [
        { label: t(verdict.indexOf('adult') === 0 ? 'parental.adult' : 'parental.mature'), tone: 'warning' },
        high ? { label: t('parental.likely'), tone: 'accent' } : { label: t('parental.possible') },
      ],
      high,
      section: t('parental.aiSection'),
      ai: true,
    };
  }

  // `reason`: why AI fell short, shown in the dialog, which would cover a toast.
  private openReview(reason = '', unasked = false): void {
    const groups = this.pendingSuggestions();
    if (!groups.length) return;
    const byKey = new Map(groups.map(group => [ruleKey(group), group]));
    const targets = (keys: string[]) => keys
      .map(key => byKey.get(key))
      .filter((group): group is GroupEntry => !!group)
      .map(groupTarget);
    // Built-in matches first: they're certain, and the AI's guesses follow under their own caption.
    const items = groups.filter(group => group.suggested).concat(groups.filter(group => !group.suggested))
      .map(group => this.reviewItem(group));
    const fromAi = items.some(item => item.section === t('parental.aiSection'));
    const source = this.sources[this.sourceIndex];
    const apply = (keys: string[], decision: ReviewDecision, on: boolean) => {
      if (decision === 'accepted') ParentalControlService.setGroupsProtected(targets(keys), on);
      else ParentalControlService.setSuggestionsDismissed(keys, on);
      this.render();
    };
    this.review.show({
      labels: {
        title: t('parental.reviewTitle'),
        subtitle: source?.account.name,
        notice: joinSentences(reason, fromAi ? t('parental.aiNotice') : '') || undefined,
        accept: t('parental.reviewLock'),
        reject: t('parental.reviewDismiss'),
        undo: t('parental.reviewUndo'),
        accepted: t('parental.locked'),
        rejected: t('parental.reviewDismissed'),
        acceptAllHigh: count => t('parental.lockAllLikely', { count }),
      },
      items,
      onDecide: (keys, decision) => apply(keys, decision, true),
      onUndo: (key, decision) => apply([key], decision, false),
      onClose: () => this.focusLeading(),
      unasked,
    });
  }

  // Back on the suggestion row, or the AI row, or the first group.
  private focusLeading(): void {
    this.groupVirtualizer.setScrollOffset(0);
    this.render();
    this.focusSelector(this.pendingSuggestions().length ? '[data-parental-suggest]'
      : this.aiAvailable() ? '[data-parental-ai]' : '[data-parental-group]');
  }

  // Rule matches are suggested already, a locked or dismissed group needs no
  // suggestion, and a hidden Live group shows nothing; the AI checks the rest.
  private aiEligible(group: GroupEntry): boolean {
    if (group.suggested || this.isGroupLocked(group)
      || ParentalControlService.suggestionDismissed(ruleKey(group))) return false;
    if (!group.members) return true;
    if (ChannelCustomizationService.isGroupHidden((group.target as LiveGroupTarget).groupKey)) return false;
    return !group.members.length
      || group.members.some(member => !ChannelCustomizationService.isHidden(channelKeyOf(member)));
  }

  private aiCandidates(): ParentalAiGroup[] {
    return this.groups
      .filter(group => this.aiEligible(group))
      .map(group => ({ key: ruleKey(group), name: group.name, samples: this.aiSamples(group) }));
  }

  // Channel names a Live group shows; never a hidden or locked one, including
  // one locked through a group of another playlist.
  private aiSamples(group: GroupEntry): string[] | undefined {
    if (!group.members) return undefined;
    const samples: string[] = [];
    for (const member of group.members) {
      if (samples.length >= AI_SAMPLES) break;
      if (ChannelCustomizationService.isHidden(channelKeyOf(member)) || this.isItemLocked(member, group)) continue;
      samples.push(member.name);
    }
    return samples;
  }

  // Runs on every render, so it rechecks only when groups or rules change.
  private aiAvailable(): boolean {
    if (this.aiProgress) return true;
    if (this.tab !== 'rules' || this.groupsLoading || !this.aiReady) return false;
    const inputs: unknown[] = [
      this.groups, ParentalControlService.rulesRevision, ParentalControlService.suggestionsRevision,
    ];
    const cache = this.aiEligibleCache;
    if (cache && sameInputs(cache.inputs, inputs)) return cache.any;
    const any = this.groups.some(group => this.aiEligible(group));
    this.aiEligibleCache = { inputs, any };
    return any;
  }

  private findWithAi(): void {
    if (this.aiProgress) return;
    const candidates = this.aiCandidates();
    if (!candidates.length) return;
    const requests = planBatches(candidates, LlmService.contextTokens(), LlmService.outputCap()).length;
    this.confirmationPrompt.show({
      title: t('parental.findWithAi'),
      message: tp('parental.aiRequests', requests),
      confirmLabel: t('parental.findWithAi'),
      cancelLabel: t('common.cancel'),
      danger: false,
      onConfirm: () => void this.runAi(candidates),
      onCancel: () => this.focusSelector('[data-parental-ai]'),
    });
  }

  private async runAi(candidates: ParentalAiGroup[]): Promise<void> {
    const source = this.sources[this.sourceIndex];
    if (!source) return;
    this.cancelAi();
    const run = { controller: new AbortController(), stopped: false };
    this.aiRun = run;
    this.aiProgress = { done: 0, total: planBatches(candidates, LlmService.contextTokens(), LlmService.outputCap()).length };
    this.render();
    this.focusSelector('[data-parental-ai]');
    const result = await suggestAdultGroups(source.kind, candidates, {
      signal: run.controller.signal,
      eligible: key => !ParentalControlService.groupProtectedByKey(key)
        && !ParentalControlService.suggestionDismissed(key),
      onProgress: (done, total) => {
        if (run.controller.signal.aborted) return;
        this.aiProgress = { done, total };
        this.render();
      },
    });
    if (this.aiRun !== run) return;
    this.aiRun = null;
    this.aiProgress = null;
    if (result.checked.length) ParentalControlService.setAiSuggestions(result.checked, result.flagged);
    const pending = this.pendingSuggestions().length;
    // The run finished behind something else the parent opened: the
    // suggestions wait on their row instead of taking over.
    const free = this.tab === 'rules' && !this.confirmationPrompt.visible && !this.review.visible
      && !this.switcher?.menuOpen;
    const failure = result.failure === 'cancelled' ? null : result.failure;
    const message = this.aiOutcome(failure, result.checked.length > 0, pending, free, run.stopped);
    if (pending && free) {
      this.render();
      this.openReview(message, true);
      return;
    }
    if (message) showToast(message);
    // Focus moves only when it was on the AI row or the render took it away.
    const key = this.focusScope.focusKey;
    const focused = key !== null ? this.findKey(key) : null;
    this.render();
    if (free && (!focused || focused.dataset.parentalAi !== undefined || !focused.isConnected)) {
      this.focusLeading();
    }
  }

  // What the parent hears once a run ends: why AI fell short, what the
  // review shows, or that suggestions wait on their row.
  private aiOutcome(
    failure: string | null,
    checked: boolean,
    pending: number,
    free: boolean,
    stopped: boolean,
  ): string {
    const waiting = pending && !free ? t('parental.reviewSuggestions', { count: pending }) : '';
    // A stopped run didn't look everywhere, so it can't claim there's nothing.
    if (!failure) return waiting || (pending || stopped ? '' : t('parental.noSuggestions'));
    // Built-in suggestions alone fill the review the parent is about to see.
    const fallback = free && pending > 0 && !checked;
    const reason = failure === 'cap' || failure === 'quota'
      ? t(fallback ? 'parental.aiLimit' : 'parental.aiLimitOnly')
      : checked ? t('parental.aiPartial')
        : t(fallback ? 'parental.aiUnavailable' : 'parental.aiFailed');
    return joinSentences(reason, waiting);
  }

  // Drops the batch in flight at once; finished batches still count.
  private stopAi(): void {
    if (!this.aiRun) return;
    this.aiRun.stopped = true;
    this.aiRun.controller.abort();
  }

  // Drops the run and whatever it would still report.
  private cancelAi(): void {
    this.aiRun?.controller.abort();
    this.aiRun = null;
    this.aiProgress = null;
  }

  private async clearCurrentExceptions(): Promise<void> {
    const group = this.groups[this.groupIndex];
    if (!group) return;
    await this.loadItems(this.groupIndex);
    if (this.groups[this.groupIndex]?.key !== group.key) return;
    ParentalControlService.clearItemRules(this.items.map(itemTarget));
    this.render();
  }

  // Other categories can make a group mixed without any per-item exception.
  private computeMixedGroups(): Set<string> {
    const mixed = new Set<string>();
    if (!this.memberGroups.size) return mixed;
    for (const [key, groupKeys] of this.memberGroups) {
      const rule = ParentalControlService.itemRuleByKey(key);
      if (!rule && groupKeys.length === 1) continue;
      const locked = rule ? rule === 'protect' : groupKeys.some(groupKey => {
        const group = this.groupsByKey.get(groupKey);
        return group && this.isGroupLocked(group);
      });
      for (const groupKey of groupKeys) {
        const group = this.groupsByKey.get(groupKey);
        if (group && locked !== this.isGroupLocked(group)) mixed.add(group.key);
      }
    }
    return mixed;
  }

  private groupState(group: GroupEntry, locked: boolean, mixed: boolean): string {
    if (mixed) {
      if (!group.members) return t('parental.partlyLocked');
      return t('parental.lockedOf', { locked: this.lockedCount(group, group.members), total: group.members.length });
    }
    return t(locked ? 'parental.locked' : 'parental.notLocked');
  }

  private lockedCount(group: GroupEntry, members: ItemEntry[]): number {
    const revision = ParentalControlService.rulesRevision;
    const cached = this.lockedCounts.get(members);
    if (cached?.revision === revision) return cached.locked;
    const locked = members.filter(member => this.isItemLocked(member, group)).length;
    this.lockedCounts.set(members, { revision, locked });
    return locked;
  }

  private isGroupLocked(group: GroupEntry): boolean {
    return ParentalControlService.groupProtectedByKey(ruleKey(group));
  }

  private isItemLocked(item: ItemEntry, group: GroupEntry | undefined): boolean {
    return ParentalControlService.itemLocked(itemTarget(item), this.itemParents(item, group));
  }

  private itemParents(
    item: ItemEntry,
    group: GroupEntry | undefined,
  ): Array<LiveGroupTarget | CatalogCategoryTarget> {
    if (group && group.target.kind !== 'live-group') {
      const keys = this.memberGroups.get(ruleKey(item));
      if (keys && keys.length > 1) {
        const parents = keys.map(key => this.groupsByKey.get(key)?.target)
          .filter((target): target is CatalogCategoryTarget => !!target && target.kind !== 'live-group');
        if (parents.length === keys.length) return parents;
      }
    }
    return item.parents ?? (group ? [groupTarget(group)] : []);
  }

  private render(): void {
    const currentGroup = this.groups[this.groupIndex];
    const tabs: Array<{ id: 'rules' | 'options'; label: string }> = [
      { id: 'rules', label: t('parental.tabLocks') },
      { id: 'options', label: t('parental.tabOptions') },
    ];
    const inItems = this.focusArea === 'item' && !!currentGroup;
    const account = this.tab === 'rules' && !!this.currentAccount();
    morph(this.container, html`
      <div class="parental-view">
        <header class="parental-header">
          <div class="parental-heading">
            <h2>${t('settings.parentalControls')}</h2>
            <div class="playlist-tabs parental-tabs" data-nav-container data-nav-leave-left=""
                 data-nav-leave-right="${account ? '.parental-account-slot' : ''}">
              ${tabs.map(tab => html`
                <div class="playlist-tab ${tab.id === this.tab ? 'active' : ''}"
                     data-focusable data-key="parental-tab:${tab.id}"
                     data-parental-tab="${tab.id}">${tab.label}</div>
              `)}
            </div>
          </div>
          ${this.renderAccount()}
        </header>
        ${this.tab === 'rules' ? this.renderRules(currentGroup) : this.renderOptions()}
        <div class="edit-hints parental-hints" data-nav-container
             data-nav-leave-left="" data-nav-leave-right="" data-nav-leave-down="">
          ${this.tab === 'rules' ? html`
            ${okHint(t('parental.toggleLock'))}
            ${keyHint('red', inItems ? t('parental.lockAllIn', { name: currentGroup.name }) : t('parental.lockAll'),
              'parental:red', { 'data-parental-action': 'red' })}
            ${keyHint('green', inItems ? t('parental.unlockAllIn', { name: currentGroup.name }) : t('parental.unlockAll'),
              'parental:green', { 'data-parental-action': 'green' })}
            ${currentGroup && this.ruleSummary().exceptions
              ? keyHint('blue', t('parental.clearSeparate', { name: currentGroup.name }),
                'parental:blue', { 'data-parental-action': 'blue' })
              : ''}
          ` : ''}
          ${doneHint('parental:back', { 'data-parental-back': '' })}
        </div>
      </div>
    `);
    this.syncListScroll('group');
    this.syncListScroll('item');
    this.mountAccount();
  }

  // The slot stays mounted (hidden when unused) so the AccountSwitcher that
  // owns its DOM is created once.
  private renderAccount(): Safe {
    const current = this.tab === 'rules' ? this.currentAccount() : undefined;
    return html`
      <div class="parental-account ${current ? '' : 'hidden'}" data-nav-container
           data-nav-leave-left=".parental-tabs .playlist-tab.active" data-nav-leave-right="">
        <span class="parental-account-name">${current?.name ?? ''}</span>
        <div class="parental-account-slot" data-key="parental-account-slot" data-morph-preserve
             data-focusable data-parental-avatar></div>
      </div>`;
  }

  private currentAccount(): PlaylistEntry | undefined {
    return this.sources.find(source => source.kind === 'vod')?.account;
  }

  private mountAccount(): void {
    const slot = this.container.querySelector<HTMLElement>('.parental-account-slot');
    if (!slot) return;
    if (!this.switcher) {
      this.switcher = new AccountSwitcher(slot, {
        onSelect: id => this.selectAccount(id),
        // The open menu owns the keys and draws its own highlight; the
        // avatar hid its ring before the menu rendered and stays hidden.
        onMenuOpen: () => Focus.push(this.accountMenuScope),
        onMenuClose: (reason, hit) => {
          Focus.pop(this.accountMenuScope);
          const avatar = reason === 'toggle' ? hit?.closest('.account-avatar') : null;
          // Closed by the pointer, the ring waits for the next key, unless the
          // pointer still rests on the avatar it clicked.
          if (InputMode.current === 'keys') this.focusScope.focus(this.focusScope.focusKey, 'key');
          else if (avatar && isHovered(avatar)) this.pick(slot, 'pointer');
          else this.concealed = true;
        },
      });
      this.switcher.init();
    }
    const current = this.tab === 'rules' ? this.currentAccount() : undefined;
    this.switcher.setAccounts(
      current ? StorageService.getPlaylists().filter(isEnabledXtreamAccount) : [],
      current?.id ?? '',
    );
  }

  private renderRules(currentGroup: GroupEntry | undefined): Safe {
    const kinds: Array<{ id: SourceKind; label: string }> = [
      { id: 'live', label: t('nav.live') },
      { id: 'vod', label: t('nav.movies') },
      { id: 'series', label: t('nav.series') },
    ];
    const playlists = this.sources
      .map((source, index) => ({ source, index }))
      .filter(({ source }) => source.kind === 'live');
    const groupRules = ParentalControlService.groupRuleKeys();
    const { lockedGroups, exceptions, mixedGroups } = this.ruleSummary();
    const groupLocked = !!currentGroup && this.isGroupLocked(currentGroup);
    return html`
      <div class="parental-toolbar">
        ${this.currentAccount() ? html`
          <div class="parental-kinds" data-nav-container data-nav-leave-left="" data-nav-leave-right="">${
            toggleGroup('parental-kind', kinds.map(kind => ({ value: kind.id, label: kind.label })), this.kind)
          }</div>` : ''}
        ${this.groups.length ? html`
          <div class="parental-summary">${raw(LOCK_ICON)}<span>${
            t(this.kind === 'live' ? 'parental.lockedGroupsSummary' : 'parental.lockedCategoriesSummary',
              { count: lockedGroups, total: this.groups.length })}</span></div>`
          : ''}
      </div>
      <div class="parental-columns">
        ${this.kind === 'live' && playlists.length > 1
          ? this.column(t('settings.playlists'), html``, playlists.map(({ source, index }) => {
            const prefix = parentalTargetKey({
              kind: 'live-group',
              playlistId: source.account.id,
              groupKey: '',
            });
            const locked = groupRules.filter(key => key.startsWith(prefix)).length;
            const unreviewed = !ParentalControlService.sourceApproved('live', source.account.id);
            return html`
              <button class="parental-row ${index === this.sourceIndex ? 'active' : ''}"
                      data-focusable data-key="${source.key}" data-parental-source="${index}">
                <span>${source.account.name}</span>
                ${isSourceEnabled(source.account)
                  ? ''
                  : html`<small>${t('parental.sourceDisabled')}</small>`}
                <strong class="${locked || unreviewed ? 'is-locked' : ''}">${
                  unreviewed ? t('parental.locked')
                    : locked ? tp('parental.lockedCount', locked) : t('parental.notLocked')}</strong>
              </button>`;
          }), 'source')
          : ''}
        ${this.column(
          t(this.kind === 'live' ? 'common.groups' : 'parental.categories'),
          this.groupsLoading || !this.groups.length
            ? html``
            : html`<span class="parental-column-note">${this.groups.length}</span>`,
          this.groupsLoading
            ? [html`<div class="parental-empty">${t('common.loading')}</div>`]
            : this.groups.length
              ? [this.suggestionRow(), this.aiRow(), this.virtualRows('group', this.groups, (group, index, top) => {
                const locked = this.isGroupLocked(group);
                const mixed = mixedGroups.has(group.key);
                return html`
                <button class="parental-row ${index === this.groupIndex ? 'active' : ''}"
                        style="top:${top}px" data-focusable data-key="${group.key}"
                        data-parental-group="${index}">
                  ${raw(lockBadge(locked ? 'locked' : 'unlocked'))}
                  <span>${group.name}</span>
                  ${group.count === null ? '' : html`<small>${group.count}</small>`}
                  ${!locked && this.suggestedFor(group)
                    ? html`<em class="parental-suggested">${t('parental.suggested')}</em>`
                    : ''}
                  <strong class="${locked || mixed ? 'is-locked' : ''}">${
                    this.groupState(group, locked, mixed)}</strong>
                </button>`;
              })]
              : [html`<div class="parental-empty">${t('parental.noGroups')}</div>`],
          'group')}
        ${this.column(
          currentGroup?.name ?? '',
          currentGroup && !this.itemsLoading ? html`
            <span class="parental-column-note">${
              t(groupLocked ? 'parental.locked' : 'parental.notLocked')}</span>
            ${exceptions
              ? html`<span class="parental-column-note">${tp('parental.setSeparatelyCount', exceptions)}</span>`
              : ''}` : html``,
          this.itemsLoading
            ? [html`<div class="parental-empty">${t('common.loading')}</div>`]
            : this.items.length
              ? [this.virtualRows('item', this.items, (item, index, top) => {
                const locked = this.isItemLocked(item, currentGroup);
                return html`
                <button class="parental-row" style="top:${top}px"
                        data-focusable data-key="${item.key}"
                        data-parental-item="${index}">
                  ${raw(lockBadge(locked ? 'locked' : 'unlocked'))}
                  <span>${item.name}</span>
                  ${currentGroup && this.hasItemException(item, currentGroup)
                    ? html`<em class="parental-exception">${t('parental.setSeparately')}</em>`
                    : ''}
                  <strong class="${locked ? 'is-locked' : ''}">${
                    t(locked ? 'parental.locked' : 'parental.notLocked')}</strong>
                </button>`;
              })]
              : [html`<div class="parental-empty">${t('parental.selectGroup')}</div>`],
          'item')}
      </div>`;
  }

  private renderOptions(): Safe {
    const config = ParentalControlService.snapshot();
    const enabled = ParentalControlService.enabled;
    const conceal = [
      { value: 'show-locked', label: t('parental.showWithLock') },
      { value: 'hide-locked', label: t('parental.hide') },
    ];
    const durations: Array<{ value: ParentalUnlockDuration; label: string }> = [
      { value: 'once', label: t('parental.askEveryTime') },
      { value: '5-minutes', label: t('parental.askAfter5') },
      { value: '15-minutes', label: t('parental.askAfter15') },
      { value: 'until-backgrounded', label: t('parental.askAfterLeaving') },
    ];
    return html`
      <div class="parental-options-pane ${enabled ? '' : 'parental-options-off'}" data-nav-container>
        <section class="parental-options-section">
          <div class="settings-item">
            <div class="settings-item-title">${t('parental.useControls')}</div>
            ${sourceToggle(enabled)}
            <div class="settings-item-hint">${
              t(enabled ? 'parental.turnOffHint' : 'parental.settingsHint')}</div>
          </div>
        </section>
        <section class="parental-options-section parental-options-rules">
          <div class="settings-item">
            <div class="settings-item-title">${t('parental.lockedInLists')}</div>
            ${toggleGroup('parental-conceal', conceal, config.concealMode)}
            <div class="settings-item-hint">${t('parental.lockedInListsHint')}</div>
          </div>
          <div class="settings-item">
            <div class="settings-item-title">${t('parental.askAgain')}</div>
            ${toggleGroup('parental-duration', durations, config.unlockDuration,
              config.concealMode === 'hide-locked' ? ['once'] : [])}
            <div class="settings-item-hint">${t('parental.askAgainHint')}</div>
          </div>
        </section>
        <section class="parental-options-section parental-options-actions">
          ${enabled ? html`
          <button class="btn btn-secondary" data-focusable data-key="parental-change-pin"
                  data-parental-change-pin>${t('parental.changePin')}</button>` : ''}
          <button class="btn btn-danger" data-focusable data-key="parental-remove-all"
                  data-parental-remove-all>${t('parental.removeAll')}</button>
        </section>
      </div>`;
  }

  private suggestionRow(): Safe {
    const count = this.pendingSuggestions().length;
    if (!count) return html``;
    return html`
      <button class="parental-row parental-suggest-row" data-focusable
              data-key="parental-suggest" data-parental-suggest>
        ${raw(LOCK_ICON)}<span>${t('parental.reviewSuggestions', { count })}</span>
      </button>`;
  }

  private aiRow(): Safe {
    if (!this.aiAvailable()) return html``;
    const progress = this.aiProgress;
    return html`
      <button class="parental-row parental-ai-row ${progress ? 'is-busy' : ''}" data-focusable
              data-key="parental-ai" data-parental-ai>
        <span><span class="ai-icon">${raw(AI_ICON)}</span>${progress
          ? t('parental.findingWithAi', { done: progress.done, total: progress.total || 1 })
          : t('parental.findWithAi')}</span>
        ${progress ? html`<small class="parental-ai-stop"><span class="edit-key key-ok">OK</span>${
          t('parental.aiStop')}</small>` : ''}
      </button>`;
  }

  // Action rows above the virtualized groups: the suggestion review, then Find with AI.
  private leadingRows(): number {
    return (this.pendingSuggestions().length ? 1 : 0) + (this.aiAvailable() ? 1 : 0);
  }

  private column(title: string, note: Safe, rows: Safe[], kind: string): Safe {
    return html`
      <section class="parental-column parental-column-${kind}" data-nav-container
               data-nav-enter="last-focused" data-nav-leave-left="" data-nav-leave-right=""
               data-nav-leave-down="${kind === 'item' ? "[data-key='parental:back']" : "[data-key='parental:red']"}">
        <header class="parental-column-head"><h3>${title}</h3>${note}</header>
        <div class="parental-list" data-parental-list="${kind}">${rows}</div>
      </section>`;
  }

  // Only the rows in view (plus overscan) are mounted; a 50,000-entry
  // catalog would otherwise rebuild every row on each render.
  private virtualRows<T>(
    kind: ListKind,
    entries: T[],
    row: (entry: T, index: number, top: number) => Safe,
  ): Safe {
    const virtualizer = this.virtualizer(kind);
    const leading = kind === 'group' ? this.leadingRows() : 0;
    virtualizer.setLeadingSize(LIST_PADDING + leading * ROW_STRIDE);
    const range = virtualizer.getRange(entries.length, this.listViewport(kind));
    const rows: Safe[] = [];
    for (let index = range.start; index < range.end; index++) {
      rows.push(row(entries[index], index, virtualizer.getItemOffset(index)));
    }
    return html`
      <div class="parental-spacer" data-key="parental-spacer:${kind}"
           style="height:${virtualizer.getTotalSize(entries.length)}px">${rows}</div>`;
  }

  private virtualizer(kind: ListKind): VirtualList {
    return kind === 'group' ? this.groupVirtualizer : this.itemVirtualizer;
  }

  private listElement(kind: ListKind): HTMLElement | null {
    return this.container.querySelector<HTMLElement>(`[data-parental-list="${kind}"]`);
  }

  private listViewport(kind: ListKind): number {
    return this.listElement(kind)?.clientHeight || FALLBACK_LIST_HEIGHT;
  }

  private syncListScroll(kind: ListKind): void {
    const list = this.listElement(kind);
    if (list) this.scrollGuard.syncOffset(list, 'vertical', this.virtualizer(kind).scrollOffset);
  }

  // Up/Down step by index, since the neighboring row may not be mounted yet.
  private moveInList(delta: number): boolean {
    const data = this.nav.focused?.dataset;
    if (!data) return false;
    if (data.parentalSuggest !== undefined || data.parentalAi !== undefined) {
      const ai = this.container.querySelector<HTMLElement>('[data-parental-ai]');
      if (delta < 0) {
        const suggest = this.container.querySelector<HTMLElement>('[data-parental-suggest]');
        if (data.parentalAi === undefined || !suggest) return false;
        this.nav.focus(suggest);
        return true;
      }
      if (data.parentalSuggest !== undefined && ai) {
        this.nav.focus(ai);
        return true;
      }
      if (!this.groups.length) return false;
      this.focusRow('group', 0);
      return true;
    }
    const kind: ListKind | null = data.parentalGroup !== undefined ? 'group'
      : data.parentalItem !== undefined ? 'item' : null;
    if (!kind) return false;
    return this.stepInList(kind, Number(kind === 'group' ? data.parentalGroup : data.parentalItem), delta);
  }

  private stepInList(kind: ListKind, from: number, delta: number): boolean {
    const index = from + delta;
    if (kind === 'group' && index < 0 && this.leadingRows()) {
      this.groupVirtualizer.setScrollOffset(0);
      this.render();
      const lead = this.container.querySelector<HTMLElement>('[data-parental-ai]')
        ?? this.container.querySelector<HTMLElement>('[data-parental-suggest]');
      if (lead) this.nav.focus(lead);
      return true;
    }
    const count = kind === 'group' ? this.groups.length : this.items.length;
    if (index < 0 || index >= count) return false;
    this.focusRow(kind, index);
    return true;
  }

  private focusRow(kind: ListKind, index: number): void {
    this.virtualizer(kind).ensureVisible(index, this.listViewport(kind));
    const selector = `[data-parental-${kind}="${index}"]`;
    // Focusing a different group already renders the new selection and scroll offset.
    let row = kind === 'group' && index !== this.groupIndex
      ? this.container.querySelector<HTMLElement>(selector) : null;
    if (!row) {
      this.render();
      row = this.container.querySelector<HTMLElement>(selector);
    }
    if (row) this.nav.focus(row);
  }

  // Left/Right always crosses to the neighboring column — geometric nav would
  // jump to the tabs when the next column is shorter than the focused row.
  private hopColumn(direction: 'left' | 'right'): boolean {
    const from = this.nav.focused;
    const column = from?.closest('.parental-column');
    if (!from || !column) return false;
    let next = direction === 'left' ? column.previousElementSibling : column.nextElementSibling;
    if (!next?.classList.contains('parental-column')) return false;
    if (next.classList.contains('parental-column-group') && this.groupIndex >= 0
        && this.groupVirtualizer.ensureVisible(this.groupIndex, this.listViewport('group'))) {
      this.render();
      next = this.container.querySelector('.parental-column-group');
      if (!next) return false;
    }
    const rows = Array.from(next.querySelectorAll<HTMLElement>('[data-focusable]'));
    if (!rows.length) return false;
    const center = (el: HTMLElement): number => {
      const rect = el.getBoundingClientRect();
      return rect.top + rect.height / 2;
    };
    const y = center(from);
    const nearest = rows.reduce((best, row) =>
      Math.abs(center(row) - y) < Math.abs(center(best) - y) ? row : best);
    this.nav.focus(rows.find(row => row.classList.contains('active')) ?? nearest);
    return true;
  }

  private focusColumn(kind: 'group' | 'item'): void {
    setTimeout(() => {
      const selector = kind === 'group' ? '[data-parental-group]' : '[data-parental-item]';
      const target = this.container.querySelector<HTMLElement>(selector);
      if (target) this.nav.focus(target);
    }, 0);
  }

  private focusSelector(selector: string): void {
    setTimeout(() => {
      const target = this.container.querySelector<HTMLElement>(selector);
      if (target) this.nav.focus(target);
    }, 0);
  }

  private focusKey(key: string): void {
    setTimeout(() => {
      const target = this.findKey(key);
      if (target) this.nav.focus(target);
    }, 0);
  }
}
