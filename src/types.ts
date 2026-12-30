export type XtreamCatchupSourceKind =
  | 'path-ts'
  | 'path-bare'
  | 'path-hls'
  | 'legacy-ts'
  | 'legacy-bare'
  | 'legacy-hls';

export interface XtreamCatchupSource {
  kind: XtreamCatchupSourceKind;
  url: string;
}

export interface Channel extends ChannelCatchup {
  id: string;
  name: string;
  logo: string;
  group: string;
  url: string;
  extras: Record<string, string> | null;
  /** Provider-specific EXTINF attributes not mapped to first-class fields. */
  sourceAttributes?: Record<string, string>;
  /** Headers declared by EXTHTTP, preserved for playback backends that support them. */
  httpHeaders?: Record<string, string>;
  /** The raw `|Name=value` header suffix split off `url`; part of the identity. */
  urlSuffix?: string;
  /** The suffix's separator when the playlist percent-encoded it (`%7C`). */
  urlSuffixSeparator?: '%7C' | '%7c';
  /** Optional logical channel number declared by the source. */
  channelNumber?: number;
  /** EPG shift in hours declared by tvg-shift/timeshift. */
  tvgShift?: number;
  /** Source metadata explicitly identifies this entry as radio. */
  radio?: boolean;
  /** Every source group when group-title or EXTGRP declares multiple groups. */
  sourceGroups?: string[];
  /** The name as delivered by the source, kept when a rename overrides `name`. */
  sourceName?: string;
  /** The group as delivered by the source, kept when a customization changes `group`. */
  sourceGroup?: string;
  /** The customization key of the effective group, kept when a group rename makes
   *  the displayed `group` differ from the key user data is stored under. */
  groupKey?: string;
  /** The stable `id` of every configured playlist this channel appears in (dedup
   *  keeps one channel object, but it can belong to several overlapping playlists).
   *  Single-source channels share the array; replace it when merging. */
  playlistIds: readonly string[];
  /** Live catalog identity. The archive may use a different stream. */
  liveStreamId?: string;
  liveAccountId?: string;
  /** The catalog explicitly associated this address with the stream. */
  xtreamDirect?: boolean;
  directExactOnly?: boolean;
  /** OTT Navigator `seek_preview` template for seek-bar preview frames. */
  seekPreview?: string;
  /** Differences from the first source, restored if a shared stream splits. */
  sourceVariants?: { playlistId: string; fields: Partial<ChannelSourceFields> }[];
}

export type ChannelSourceFields = ChannelCatchup & Pick<Channel,
  'id' | 'name' | 'logo' | 'group' | 'sourceGroups' | 'tvgShift' | 'channelNumber' | 'radio'
  | 'sourceAttributes' | 'seekPreview'>;

interface ChannelCatchup {
  catchup: string;
  catchupSource: string;
  /** Xtream account and stream identity used for program-level archive checks. */
  catchupAccountId?: string;
  catchupStreamId?: string;
  catchupDays: number;
  /** Catch-up came only from archive days, with no type or source, so an
   *  Xtream archive for the stream takes precedence. */
  catchupDerived?: boolean;
  /** Catch-up came from the #EXTM3U header's defaults: a later channel's own
   *  attribute revokes it, and an Xtream archive for the stream replaces it. */
  catchupInherited?: boolean;
  /** Hours added to the times in an M3U catch-up URL (`catchup-correction`). */
  catchupCorrection?: number;
  /** Provider timezone used to format Xtream's wall-clock timeshift path. */
  catchupTimeZone?: string;
  /** Fixed fallback when the provider timezone is absent or unsupported. */
  catchupTimeOffsetMinutes?: number;
}

/** The last played live channel, for autoplay: the identities resolve it
 *  most precise first (exact, stream, key), the index last. */
export interface LastChannel {
  index: number;
  key?: string;
  stream?: string;
  exact?: string;
}

export type LivePlaybackStatus = 'loading' | 'playing' | 'buffering' | 'paused' | 'error';

export interface LivePlaybackSnapshot {
  channel: Channel;
  muted: boolean;
  status: LivePlaybackStatus;
  /** What a failed channel says, set while status is 'error' after recovery gave up. */
  failure: string | null;
}

export type ChannelHealthStatus = 'healthy' | 'suspect' | 'unavailable';

export interface ChannelHealthRecord {
  status: ChannelHealthStatus;
  consecutiveFailures: number;
  lastCheckedAt: number;
  lastHealthyAt?: number;
  latencyMs?: number;
  error?: string;
}

/** One playlist tab. `id` is the configured playlist's stable id (so two
 *  playlists sharing a name stay distinct); `name` is the display label. */
export interface PlaylistTab {
  id: string;
  name: string;
}

export interface EpgSource {
  url: string;
  playlistIds: string[];
  kind: 'manual' | 'm3u' | 'xtream';
  /** User correction applied after parsing; cached source timestamps stay unchanged. */
  offsetMinutes?: number;
}

export type { ManualEpgSource } from '../shared/setup';

export interface ParsedPlaylist {
  channels: Channel[];
  groups: string[];
  /** First EPG URL retained for backward compatibility. */
  epgUrl: string;
  epgUrls: string[];
  headerAttributes: Record<string, string>;
  maxConnections?: number;
  name?: string;
  format: PlaylistFormat;
  issues: PlaylistParseIssue[];
}

export type PlaylistFormat =
  | 'extended-m3u'
  | 'dash'
  | 'hls-master'
  | 'hls-media'
  | 'simple-m3u'
  | 'xmltv'
  | 'json'
  | 'html'
  | 'unknown';

export interface PlaylistFormatDetection {
  format: PlaylistFormat;
  confidence: number;
  reason: string;
  hadBom: boolean;
}

export interface PlaylistParseIssue {
  level: 'warning' | 'error';
  code: string;
  message: string;
  line: number;
}

export interface Programme {
  start: Date;
  stop: Date;
  title: string;
  description: string;
  category: string;
  icon: string;
  /** XMLTV `catchup-id`: the program's id on the archive server. */
  catchupId?: string;
}

export interface EpgChannel {
  name: string;
  icon: string;
  /** Additional XMLTV display names used for playlist channel matching. */
  aliases?: string[];
}

export interface ParsedEpg {
  channels: Record<string, EpgChannel>;
  programmes: Record<string, Programme[]>;
  /** True when `channels` contains the feed catalog even if programmes were filtered. */
  channelCatalogComplete?: boolean;
  /** Optional human-readable feed name declared on the XMLTV root element. */
  sourceName?: string;
  /** Minutes east of UTC declared by the feed's timestamps (e.g. +0100 -> 60), or null if none carry an offset. */
  tzOffsetMinutes?: number | null;
}

/** Which Xtream Live categories an account loads. `include` lists the kept
 *  categories, so a new provider category stays out; `exclude` lists the
 *  dropped ones, so a new category is kept. */
export interface XtreamLiveCategoryFilter {
  mode: 'include' | 'exclude';
  ids: string[];
}

/** Category ids an account's user has reviewed, kept outside the playlist
 *  entry so updating it never invalidates the parsed-playlist cache. */
export interface XtreamLiveCategorySnapshot {
  /** Every category id the user has seen in the picker. */
  knownIds: string[];
  /** New ids a toast has already announced. */
  announcedIds: string[];
  /** Live-channel count per category id from the latest full catalog. */
  counts: Record<string, number>;
}

export interface PlaylistEntry {
  /** Stable identity assigned once at creation. Keys channel membership and the
   *  playlist tabs, so deleting/reordering/renaming never shifts the others and
   *  two playlists sharing a URL or name stay independent. */
  id: string;
  name: string;
  /** For 'xtream' entries this is the normalized portal base (`http://host:port`);
   *  the get.php/xmltv.php URLs are derived from it + credentials at load time. */
  url: string;
  /** 'upload' entries are auto-managed by the local bundled service; 'xtream' is an
   *  Xtream Codes account; absent/'url' are user-entered M3U URLs. */
  source?: 'upload' | 'url' | 'xtream';
  /** False temporarily removes this source from every content surface without
   *  deleting its configuration or user data. Missing/true means enabled. */
  enabled?: boolean;
  /** Credentials and live output preference for an 'xtream' entry. */
  xtream?: {
    username: string;
    password: string;
    liveOutput?: import('./utils/xtream-url').XtreamLiveOutputPreference;
    liveCategories?: XtreamLiveCategoryFilter;
  };
  /** Channel count, populated for 'upload' entries by reconcile() from UploadMeta. */
  count?: number;
  /** When an 'upload' entry's file was last written; a re-upload changes it. */
  revision?: number;
}

/** A per-channel display customization, keyed by `channelKey(ch)`. */
export interface ChannelOverride {
  /** Display name replacing the source name. Absent = use the source name. */
  name?: string;
  /** Target group key. Absent = the source group. */
  group?: string;
  /** Composite EPG source/channel key. Absent = use automatic matching. */
  epgChannelId?: string;
  /** Correction added to the EPG source offset. Absent = follow the source exactly. */
  epgOffsetDeltaMinutes?: number;
  hidden?: boolean;
}

/** A per-group customization, keyed by the group's customization key. */
export interface GroupOverride {
  name?: string;
  hidden?: boolean;
}

/** The local channel customization record (reorder / hide / rename / regroup).
 *  Keyed by channelKey and group key, so it survives a provider
 *  reordering or renaming channels. */
export interface ChannelCustomization {
  version: number;
  overrides: Record<string, ChannelOverride>;
  /** Explicit channel order (channelKey list). Empty until the first move. */
  order: string[];
  /** Explicit group order (group keys). Empty until the first move. */
  groupOrder: string[];
  groupOverrides: Record<string, GroupOverride>;
  /** User-created groups, so an empty one still lists and keeps its position. */
  customGroups: string[];
  /** Tidy-up suggestions the user dismissed, by suggestion id, oldest first. */
  tidyDismissed?: string[];
}

export type ParentalRuleValue = 'allow' | 'protect';
export type ParentalConcealMode = 'show-locked' | 'hide-locked';
export type ParentalUnlockDuration =
  | 'once'
  | '5-minutes'
  | '15-minutes'
  | 'until-backgrounded';

export interface ParentalPinThrottle {
  failures: number;
  lockouts: number;
  blockedUntil: number;
}

export interface ParentalPinRecord {
  algorithm: 'sha256';
  salt: string;
  digest: string;
}

export interface ParentalControlConfig {
  version: number;
  enabled: boolean;
  pin: ParentalPinRecord | null;
  concealMode: ParentalConcealMode;
  unlockDuration: ParentalUnlockDuration;
  /** Serialized live-group or Xtream-category targets. */
  groupRules: Record<string, 'protect'>;
  /** Serialized live-channel or Xtream-item targets. */
  itemRules: Record<string, ParentalRuleValue>;
  /** `kind|sourceId` keys the parent has reviewed; any other source is locked. */
  approvedSources: string[];
  /** Group target keys whose lock suggestion the parent dismissed. */
  dismissedSuggestions: string[];
  /** Group target keys the AI flagged, with its verdict. */
  aiSuggestions: Record<string, ParentalAiVerdict>;
}

export type ParentalAiVerdict = 'adult-high' | 'adult-low' | 'mature-high' | 'mature-low';

export interface LiveGroupTarget {
  kind: 'live-group';
  playlistId: string;
  groupKey: string;
}

export interface LiveChannelTarget {
  kind: 'live-channel';
  channelKey: string;
  alternateKeys?: readonly string[];
}

export interface CatalogCategoryTarget {
  kind: 'vod-category' | 'series-category';
  accountId: string;
  categoryId: string;
}

export interface CatalogItemTarget {
  kind: 'vod-item' | 'series-item';
  accountId: string;
  itemId: string;
}

export type ParentalParentTarget = LiveGroupTarget | CatalogCategoryTarget;
export type ParentalItemTarget = LiveChannelTarget | CatalogItemTarget;
export type ParentalAccessIntent =
  | 'browse'
  | 'preview'
  | 'play'
  | 'resume'
  | 'reminder'
  | 'manage';

export interface ParentalAccessRequest {
  target: ParentalItemTarget;
  parents: ParentalParentTarget[];
  intent: ParentalAccessIntent;
  label: string;
}

export type ParentalAccessDecision =
  | { allowed: true }
  | {
      allowed: false;
      concealed: boolean;
      reason: 'item' | 'parent';
    };

export interface CatchupInfo {
  start: number;
  end: number;
  title: string;
  description: string;
  icon: string;
  /** EPG feed that supplied the corrected programme times. */
  epgSourceUrl?: string;
  /** XMLTV `catchup-id` of the program, for `{catchup-id}` URLs. */
  catchupId?: string;
  /** If set, seek to this position (seconds) once metadata loads — set by resume callers. */
  resumeSecs?: number;
}

/** A user-set reminder for an upcoming program. Keyed by channelKey + startMs. */
export interface Reminder {
  channelKey: string;
  channelName: string;
  playlistIds?: string[];
  epgSourceUrl?: string;
  title: string;
  startMs: number;
  stopMs: number;
  /** Set once the user answers the in-app OK/Cancel prompt, so it isn't shown again. */
  answered?: boolean;
}

/** Which timezone EPG times are displayed in: the device's, or the feed's. */
export type TzMode = 'device' | 'feed';
export type GuideLayout = 'schedule' | 'timeline';

export type BuiltinChannelGroup = 'all' | 'favorites' | 'recently-watched';
export type ChannelGroupId = `builtin:${BuiltinChannelGroup}` | `source:${string}`;

/** Group key for channels the playlist left ungrouped. A key, never a label —
 *  views translate it, so a provider group literally named "Uncategorized"
 *  stays its own group instead of merging into this bucket. */
export const UNCATEGORIZED_GROUP = 'builtin:uncategorized';

/** The view a channel was launched from — Live's sidebar, the EPG grid, or the
 *  in-player sidebar all carry one of these alongside the channel index they
 *  hand the player, so channel_up/channel_down can step within that same
 *  view instead of the whole (unfiltered) channel list. */
export interface ChannelScope {
  group: ChannelGroupId;
  playlist?: string;
}

/** Whether channel_up/channel_down cycles the entire channel list ('global',
 *  the default) or stays within the launch scope above ('active'). */
export type ChannelCycleMode = 'global' | 'active';

/** How a channel whose playlist sets HTTP headers sends them: 'luna' through
 *  the media service, 'proxy' through the bundled service's loopback proxy,
 *  and 'off' plays it on the video element without them. */
export type HeaderPlayback = 'off' | 'luna' | 'proxy';

export type NavDirection = 'up' | 'down' | 'left' | 'right';

export type Action =
  | 'up' | 'down' | 'left' | 'right'
  | 'select' | 'back'
  | 'red' | 'green' | 'yellow' | 'blue'
  | 'channel_up' | 'channel_down'
  | 'play' | 'pause' | 'stop'
  | 'rewind' | 'fast_forward'
  | 'number' | 'number_input' | 'number_cancel';

export interface NumberEvent {
  number: number;
  /** The raw digits typed so far, for the on-screen entry indicator. */
  digits?: string;
}

/** A selectable audio track exposed by the active player (the picker's view model). */
export interface AudioTrackOption {
  index: number;
  label: string;
  active: boolean;
  /** False = shown but not switchable — a same-language rendition webOS collapsed
   *  out of the native list. Defaults to switchable when absent. */
  available?: boolean;
}

/** Normalized audio rendition, unified across the hls.js list and the native
 *  HTMLMediaElement.audioTracks list so one selection routine serves both. */
export interface AudioOption {
  index: number;
  name: string;
  lang: string;
  isDefault: boolean;
  active: boolean;
}

/** A remembered audio-track choice, matched against future streams by name then language. */
export interface AudioPref {
  name: string;
  lang: string;
}

/** App-wide track languages, used where a stream has no remembered pick. */
export interface TrackLanguageConfig {
  // '' is the stream's default track, 'original' the title's original language, else a language tag.
  audioLanguage: string;
  // With the subtitle language set, keep subtitles off while the audio is in it.
  hideSameLanguageSubtitles: boolean;
  tmdbApiKey: string;
}

/** A title's original language as TMDB gives it ('' when it gave none). */
export interface TmdbLanguage {
  lang: string;
  countries: string[];
}

/** An audio rendition declared in an HLS master playlist (EXT-X-MEDIA:TYPE=AUDIO). */
export interface ManifestAudio {
  name: string;
  lang: string;
  isDefault: boolean;
  atmos?: boolean;
}

/** A selectable subtitle track for the picker. `index` -1 is the synthetic "Off"
 *  row the menu prepends; real tracks index into the player's track list. */
export interface SubtitleTrackOption {
  index: number;
  // Keep the same menu row when native playback takes over an MKV track.
  menuIndex?: number;
  label: string;
  active: boolean;
  /** False = shown but not switchable — a rendition the platform didn't expose
   *  as a native textTrack. Defaults to switchable when absent. */
  available?: boolean;
  // Shown beside the label, e.g. translation progress.
  detail?: string;
  // An AI translation: the name of the subtitle it translates, and the
  // target's short tag for the menu (EN, 繁中).
  aiSource?: string;
  aiCode?: string;
}

/** A language the player menu offers to translate subtitles into. */
export interface TranslationLanguageOption {
  code: string;
  label: string;
  // The shown subtitle is the translation into it.
  active: boolean;
}

/** Normalized subtitle rendition, unified across the hls.js list and the native
 *  HTMLMediaElement.textTracks list so one selection routine serves both. */
export interface SubtitleOption {
  index: number;
  menuIndex?: number;
  // The generated name saved before an unnamed native track replaced its MKV twin.
  matchName?: string;
  name: string;
  lang: string;
  isDefault: boolean;
  isForced: boolean;
  active: boolean;
}

/** A remembered subtitle choice. `off` records an explicit "no subtitles" so it
 *  survives re-tunes; `cc` records the in-band CEA-608/708 toggle (drawn by the
 *  native compositor, not a track); otherwise matched against future streams by
 *  name then language. */
export interface SubtitlePref {
  off: boolean;
  name: string;
  lang: string;
  cc?: boolean;
  // The pick was a forced track, which can share its name with the full one.
  forced?: boolean;
  // The pick was an AI translation of the subtitle named above into this language.
  translateTo?: string;
}

export interface DashSubtitleSegment {
  url: string;
  start: number;
  duration: number;
  range?: string;
}

export interface DashSubtitleSource {
  kind: 'webvtt' | 'native';
  url?: string;
  segments?: DashSubtitleSegment[];
  // A dynamic MPD lists these segments itself, so only a re-read MPD has new ones.
  needsManifestRefresh?: true;
}

/** A subtitle rendition declared by an HLS master or DASH MPD. */
export interface ManifestSubtitle {
  name: string;
  lang: string;
  isDefault: boolean;
  isForced: boolean;
  dash?: DashSubtitleSource;
}

/** An in-band closed-caption track declared in an HLS master
 *  (EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS) — CEA-608 (INSTREAM-ID CC1-4) or
 *  CEA-708 (SERVICE1-63). These ride inside the video ES; webOS draws them via
 *  the native compositor (setSubtitleEnable), never as a textTrack. */
export interface ManifestClosedCaption {
  name: string;
  lang: string;
  instreamId: string;
  isDefault: boolean;
}

// --- Xtream Codes catalog (Movies & Series).
// Kept separate from Channel. Every item carries accountId (the PlaylistEntry.id
// of its Xtream account) so per-account scoping and resume keys stay unambiguous.

export interface VodCategory {
  isAdult?: boolean;
  id: string;
  name: string;
}

export interface VodItem {
  isAdult?: boolean;
  accountId: string;
  streamId: string;
  name: string;
  poster: string;
  rating: string;
  categoryId: string;
  categoryIds?: string[];
  containerExtension: string;
  addedAt?: number;
  year?: number;
  genre?: string;
  backdrop?: string;
}

// A sidecar subtitle file (SRT or WebVTT) delivered alongside an Xtream VOD
// stream, listed in get_vod_info / get_series_info. Loaded on demand and drawn
// as a native text track, not muxed into the video.
export interface SidecarSubtitle {
  id: string;
  name: string;
  lang: string;
  url: string;
  text?: string;
  forced?: boolean;
}

export interface VodInfo {
  rating?: string;
  containerExtension?: string;
  plot: string;
  cast: string;
  director: string;
  genre: string;
  releaseDate: string;
  durationSecs: number;
  poster: string;
  backdrop: string;
  subtitles: SidecarSubtitle[];
  imdbId: string;
  tmdbId: string;
  year: number;
  // A YouTube video ID; absent from details cached before trailers existed.
  trailer?: string;
}

export interface SeriesCategory {
  isAdult?: boolean;
  id: string;
  name: string;
}

export interface SeriesItem {
  isAdult?: boolean;
  accountId: string;
  seriesId: string;
  name: string;
  poster: string;
  rating: string;
  categoryId: string;
  categoryIds?: string[];
  addedAt?: number;
  year?: number;
  genre?: string;
  backdrop?: string;
}

export interface Episode {
  id: string;
  title: string;
  season: number;
  episode: number;
  containerExtension: string;
  durationSecs: number;
  plot: string;
  poster: string;
  subtitles: SidecarSubtitle[];
}

export interface SeriesInfo {
  backdrop: string;
  plot: string;
  cast: string;
  director: string;
  genre: string;
  releaseDate: string;
  episodeRunTimeMins: number;
  poster: string;
  rating: string;
  imdbId: string;
  tmdbId: string;
  year: number;
  trailer?: string;
  seasons: number[];
  episodesBySeason: Record<number, Episode[]>;
}

export type WatchlistKind = 'vod' | 'series';

/** A title the viewer finished or put away: a movie or episode is watched, a movie or series hidden. */
export type CatalogMarkKind = 'vod' | 'series' | 'episode';

export interface CatalogMark {
  accountId: string;
  kind: CatalogMarkKind;
  itemId: string;
  watched?: boolean;
  hidden?: boolean;
  updatedAt: number;
}

export interface WatchlistEntry {
  categoryIds?: string[];
  accountId: string;
  kind: WatchlistKind;
  itemId: string;
  name: string;
  poster: string;
  rating: string;
  categoryId: string;
  containerExtension?: string;
  addedAt: number;
}

// Local resume store: last playback position per catalog item. Persisted in
// IndexedDB (Xtream doesn't persist third-party resume). `kind` lets Movies and
// Series share one store. name/poster are denormalized so the
// "Continue watching" rail renders without a catalog round-trip.
export type ResumeKind = 'vod' | 'episode';

export interface ResumeEntry {
  categoryIds?: string[];
  accountId: string;
  kind: ResumeKind;
  itemId: string;
  name: string;
  poster: string;
  ext: string;        // container extension, to rebuild the stream URL when resuming from the Continue rail
  position: number;   // seconds into the stream
  duration: number;   // total seconds, or 0 if unknown
  updatedAt: number;  // epoch ms, for recency ordering
  episodeQueue?: VodQueueItem[];
  watchlistOwner?: WatchlistOwner;
  /** An episode's own season and number; absent on legacy entries. */
  season?: number;
  episode?: number;
  /** An episode's series ids, for the online subtitle search. */
  imdbId?: string;
  tmdbId?: string;
  /** Catalog category at save time, so parental rules apply from the Continue rail. */
  categoryId?: string;
}

// Structured metadata for online subtitle search (passed from Xtream catalog to player).
export interface SearchMeta {
  // An episode carries its series' ids.
  imdbId?: string;
  tmdbId?: string;
  year?: number;
  season?: number;
  episode?: number;
}

/** Resume/history entry for a catch-up programme playback session.
 *  Keyed by channelKey + progStart; stored per-programme so the EPG can
 *  surface watched/in-progress status and the player can resume mid-programme. */
export interface CatchupProgressEntry {
  channelKey: string;
  progStart: number;   // programme start epoch ms
  progEnd: number;     // programme end epoch ms
  epgSourceUrl?: string;
  title?: string;      // display snapshot for Recently Watched
  description?: string;
  icon?: string;
  catchupId?: string;  // XMLTV catchup-id, for `{catchup-id}` catch-up URLs
  position: number;    // playback position seconds
  duration: number;    // media duration seconds (0 = unknown)
  updatedAt: number;   // epoch ms of last checkpoint
  completed: boolean;  // true once the programme has been watched to the end
}

/** Resume point for a playlist channel that plays a single movie file. */
export interface ChannelResumeEntry {
  channelKey: string;
  position: number;    // seconds into the file
  duration: number;    // seconds
  updatedAt: number;   // epoch ms
}

export interface RecentlyWatchedLiveEntry {
  channelKey: string;
  updatedAt: number;
}

export interface VodQueueItem {
  categoryIds?: string[];
  url: string;
  title: string;
  poster: string;
  accountId: string;
  itemId: string;
  kind: ResumeKind;
  /** Category and owning catalog item used by parental-control rules. */
  categoryId?: string;
  parentalItemId?: string;
  subtitles: SidecarSubtitle[];
  searchMeta?: SearchMeta;
  /** An episode's own title, shown apart from its series name. */
  episodeTitle?: string;
  watchlistOwner?: WatchlistOwner;
}

export interface WatchlistOwner {
  kind: 'series';
  itemId: string;
  /** The series' own name and poster, so Continue Watching shows the series; absent on legacy entries. */
  name?: string;
  poster?: string;
}

// A VOD playback request handed to the player's VOD mode. The player derives no
// channel context from this; onBack returns the UI to the originating screen.
export interface VodPlayback extends VodQueueItem {
  resumeSecs: number;
  episodeQueue?: VodQueueItem[];
  /** Episodes before this one, oldest first, for the previous-episode control. */
  previousEpisodes?: VodQueueItem[];
  /** Transient movie queue created only when playback starts from Watchlist. */
  watchlistQueue?: VodQueueItem[];
  /** The episode is where its series stands (auto-advanced or resumed), so it keeps a point from 0s. */
  holdsSeriesPlace?: boolean;
  onBack: () => void;
}
