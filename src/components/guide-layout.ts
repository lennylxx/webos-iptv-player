import type { Action, Channel, GuideLayout, LivePlaybackSnapshot, Programme } from '../types';
import type { FocusScope, Via } from '../navigation/focus-scope';
import type { Safe } from '../utils/dom';
import type { VirtualList } from '../utils/virtual-list';
import type { VirtualScrollGuard } from '../utils/virtual-scroll';

export type FocusCol = 'playlists' | 'filters' | 'channels' | 'dates' | 'legend' | 'programmes' | 'timeline' | 'preview';
export type FilterFocus = 'group' | 'search';
export type VisibleChannel = { channel: Channel; globalIndex: number };

// The programme pane and the archive lookup follow a channel once the D-pad
// rests on it this long.
export const PANE_SETTLE_MS = 150;

/** Where the Guide is, whichever layout shows it. */
export interface GuideState {
  focusCol: FocusCol;
  filterFocus: FilterFocus;
  selectedChannelIdx: number;
  selectedPlaylist: string;
  playlistFocusIdx: number;
  groupOpen: boolean;
  channelSearchPending: boolean;
  loadingChannels: boolean;
  // The Live preview setting as of the last render: the guide keeps a window
  // for the picture, which LivePreview fills.
  previewShown: boolean;
  playing: LivePlaybackSnapshot | null;
}

/** Whether the window takes the keys, which an empty one does not. */
export function previewPlays(state: GuideState): boolean {
  return state.previewShown && !!state.playing;
}

/** What a render hands the layout: the controls both show, and where to put them back. */
export interface GuideFrame {
  placeFocus: boolean;
  playlistTabs: Safe | '';
  groupControl: Safe;
  searchBox: Safe;
  // Called once the layout's nodes are in place.
  syncGroupList(): void;
}

export interface RingProgramme {
  channel: Channel | undefined;
  programme: Programme | null;
}

/** One way to lay the Guide out. Guide sends what happens to the one it shows. */
export interface GuideLayoutView {
  render(frame: GuideFrame): void;
  /** The other layout takes over. */
  release(): void;
  leaveView(): void;
  /** Around every key, those Guide answers itself included. */
  beforeKey(action: Action): void;
  afterKey(): void;
  /** A key left to the layout. */
  act(action: Action): void;
  /** True when the click was on something of the layout's own. */
  click(event: MouseEvent, target: HTMLElement): boolean;
  hover(target: HTMLElement): void;
  /** The focus key for the layout's own columns. */
  key(): string | null;
  /** The element behind one of its keys. */
  resolve(key: string): HTMLElement | null;
  /** Scrolls it into view: true when that moved something, null when it needed no move. */
  reveal(key: string): boolean | null;
  focusedProgramme(): Programme | undefined;
  /** The program the ring rests on; null when the keys rest on none. */
  ringProgramme(): RingProgramme | null;
  /** Whether Green translates from where the keys rest. */
  takesTranslateKey(): boolean;
  updateHints(): void;
  translationsChanged(): void;
  /** What the window shows changed, or how far along it is. */
  paintPreview(): void;
  /** Another channel plays in the window, or none does. */
  playingChanged(): void;
  /** The hours it shows, which the archive is asked for. */
  archiveWindow(): { from: number; to: number };
  archiveLoaded(channel: Channel): void;
}

/** What the layouts ask of Guide. */
export interface GuideHost {
  readonly container: HTMLElement;
  readonly state: GuideState;
  readonly scrollGuard: VirtualScrollGuard;
  layout(): GuideLayout;
  focusScope(): FocusScope;
  promptVisible(): boolean;
  visibleChannels(): VisibleChannel[];
  guideRange(): { min: number; max: number } | null;
  render(placeFocus?: boolean): void;
  paint(via: Via): void;
  syncFocus(): void;
  /** Lets the schedule's pane catch up with the selection; true when it was behind. */
  releasePane(): boolean;
  revealRow(
    list: HTMLElement | null,
    find: () => HTMLElement | null,
    virtualizer: VirtualList,
    index: number,
    settled: (list: HTMLElement) => void,
  ): boolean | null;
  searchInputFocused(): boolean;
  blurSearchInput(): void;
  openSearchInput(): void;
  openGroupMenu(): void;
  selectPlaylist(id: string): void;
  revealTabBar(): void;
  manageReminders(): void;
  legend(): Safe;
  expandPreview(): void;
  isPlaying(channel: Channel | undefined): boolean;
  isReplaying(channel: Channel, programme: Programme): boolean;
  playChannelLive(): void;
  activateFocusedProgramme(): Promise<void>;
  hasReminder(channel: Channel, startMs: number): boolean;
  programmeOkLabel(channel: Channel, programme: Programme): string | null;
  canToggleTranslation(): boolean;
  loadArchiveAvailability(channel: Channel | undefined): void;
}

export function keyIndex(key: string, prefix: string): number {
  return key.indexOf(prefix) === 0 ? Number(key.slice(prefix.length)) : -1;
}
