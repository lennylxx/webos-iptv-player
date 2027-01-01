import type { Channel, Reminder, VodQueueItem } from '../types';
import { DRM_OPTION_KEYS } from '../services/drm-option-keys';

// FNV-1a (32-bit) — fast, dependency-free, non-cryptographic. Good enough for a
// stable short identity key; collisions are negligible at playlist scale.
export function fnv1a(s: string, h = 0x811c9dc5): string {
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // padStart is a JS polyfill on Chromium 53, and this runs per channel.
  return HEX[h >>> 28] + HEX[(h >>> 24) & 15] + HEX[(h >>> 20) & 15] + HEX[(h >>> 16) & 15]
    + HEX[(h >>> 12) & 15] + HEX[(h >>> 8) & 15] + HEX[(h >>> 4) & 15] + HEX[h & 15];
}

const HEX = '0123456789abcdef';

const VOLATILE_QUERY_PARAMS = new Set([
  'access_token',
  'auth',
  'auth_token',
  'e',
  'exp',
  'expires',
  'expiry',
  'hdnea',
  'hdnts',
  'key',
  'mac',
  'signature',
  'sig',
  'token',
  'wmsauthsign',
]);

function queryParamName(part: string): string {
  const raw = part.split('=', 1)[0].replace(/\+/g, ' ');
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

export function stableStreamUrl(url: string): string {
  const withoutFragment = url.split('#')[0];
  const queryAt = withoutFragment.indexOf('?');
  if (queryAt < 0) return withoutFragment;
  const base = withoutFragment.slice(0, queryAt);
  const query = withoutFragment.slice(queryAt + 1)
    .split('&')
    .filter(part => part && !VOLATILE_QUERY_PARAMS.has(queryParamName(part)))
    .sort()
    .join('&');
  return query ? `${base}?${query}` : base;
}

/** The location line as the playlist wrote it, header suffix included, so
 *  splitting headers off `url` never changes a channel's identity. */
export function channelIdentityUrl(ch: Channel): string {
  return withUrlSuffix(ch, ch.url || '');
}

function withUrlSuffix(ch: Channel, url: string): string {
  return ch.urlSuffix ? `${url}${ch.urlSuffixSeparator ?? '|'}${ch.urlSuffix}` : url;
}

interface KeyMemo {
  identity: string;
  key?: string;
  alternates?: readonly string[];
  records?: readonly string[];
}

// Every boot keys each channel several times (customization, indexes, EPG);
// hashing 200k URLs once per pass dominated the main thread.
const keyMemos = new WeakMap<Channel, KeyMemo>();

// Bind on both cache and network loads, without changing the serialized playlist.
export function bindChannelKey(ch: Channel, key: string, alternates?: readonly string[]): void {
  keyMemos.set(ch, { identity: channelIdentityUrl(ch), key, alternates });
}

function keyMemo(ch: Channel): KeyMemo {
  const identity = channelIdentityUrl(ch);
  let memo = keyMemos.get(ch);
  if (!memo || memo.identity !== identity) {
    memo = { identity };
    keyMemos.set(ch, memo);
  }
  return memo;
}

export function channelUrlKey(ch: Channel): string {
  return fnv1a(stableStreamUrl(channelIdentityUrl(ch)));
}

const noKeys: readonly string[] = [];

// A merged row also answers to its manual URL key, only while the sources overlap.
export function alternateChannelKeys(ch: Channel, primary = channelKey(ch)): readonly string[] {
  const keys = keyMemos.get(ch)?.alternates ?? noKeys;
  if (!ch.playlistIds || ch.playlistIds.length < 2) return keys;
  const manual = channelUrlKey(ch);
  return manual !== primary && !keys.includes(manual) ? keys.concat(manual) : keys;
}

// Locks and reminders can match an address that does not establish record ownership.
export function bindRecordKeys(ch: Channel, keys: readonly string[] = noKeys): void {
  keyMemo(ch).records = keys;
}

export function recordChannelKeys(ch: Channel, primary = channelKey(ch)): readonly string[] {
  return keyMemos.get(ch)?.records ?? alternateChannelKeys(ch, primary);
}

export function matchesChannelKey(ch: Channel, key: string): boolean {
  const primary = channelKey(ch);
  return primary === key || alternateChannelKeys(ch, primary).includes(key);
}

// Row order chooses what to play, never whether two keys identify the same channel.
interface ChannelIdentityIndex {
  first: Map<string, number>;
  duplicates: Map<string, number[]>;
  primary: Map<string, string>;
  indexed: number;
}

const identityIndexes = new WeakMap<Channel[], ChannelIdentityIndex>();

export function channelIdentityIndex(channels: Channel[]): ChannelIdentityIndex {
  let index = identityIndexes.get(channels);
  if (!index) {
    index = { first: new Map(), duplicates: new Map(), primary: new Map(), indexed: 0 };
    identityIndexes.set(channels, index);
  }
  // Progressive loads append to the same array before publishing the final list.
  const { first, duplicates, primary } = index;
  const add = (key: string, i: number): void => {
    const previous = first.get(key);
    if (previous === undefined) first.set(key, i);
    else if (previous !== i) {
      const rows = duplicates.get(key);
      if (rows) rows.push(i);
      else duplicates.set(key, [previous, i]);
    }
  };
  for (let i = index.indexed; i < channels.length; i++) {
    const key = channelKey(channels[i]);
    add(key, i);
    for (const alternate of alternateChannelKeys(channels[i], key)) {
      add(alternate, i);
      primary.set(alternate, key);
    }
  }
  index.indexed = channels.length;
  return index;
}

// A URL hash alone cannot identify the account that created a legacy reminder.
export function reminderBelongsTo(item: { playlistIds?: readonly string[] }, channel: Channel): boolean {
  return !item.playlistIds?.length || item.playlistIds.some(id => channel.playlistIds.includes(id));
}

export function reminderChannelIndex(
  channels: Channel[], item: { channelKey: string; playlistIds?: readonly string[] }, unique = false,
): number {
  const { first, duplicates } = channelIdentityIndex(channels);
  const index = first.get(item.channelKey);
  if (index === undefined) return -1;
  const rows = duplicates.get(item.channelKey);
  if (!rows) return reminderBelongsTo(item, channels[index]) ? index : -1;
  let match = -1;
  for (const i of rows) {
    if (!reminderBelongsTo(item, channels[i])) continue;
    if (!unique) return i;
    if (match >= 0) return -1;
    match = i;
  }
  return match;
}

export function reminderChannelKey(channels: Channel[], item: Pick<Reminder, 'channelKey' | 'playlistIds'>): string | null {
  const index = reminderChannelIndex(channels, item);
  return index < 0 ? null : channelKey(channels[index]);
}

export function primaryChannelKey(channels: Channel[], key: string): string {
  return channelIdentityIndex(channels).primary.get(key) ?? key;
}

// A merged manual favorite stays on its manual key when the sources split.
export function favoriteKey(ch: Channel, favorites: readonly string[]): string {
  const key = channelKey(ch);
  return recordChannelKeys(ch, key).find(other => favorites.includes(other)) ?? key;
}

/** Stable per-stream identity used by all channel-scoped data. */
export function channelKey(ch: Channel): string {
  const memo = keyMemo(ch);
  if (memo.key === undefined) memo.key = fnv1a(stableStreamUrl(memo.identity));
  return memo.key;
}

/** Every HTTP header the channel declares; parsed headers win over the
 *  EXTVLCOPT extras that older playlist caches carry on their own. */
export function channelHttpHeaders(ch: Channel): Record<string, string> {
  const headers: Record<string, string> = {};
  const referer = ch.extras?.['http-referrer'];
  const userAgent = ch.extras?.['http-user-agent'];
  if (referer) headers.Referer = referer;
  if (userAgent) headers['User-Agent'] = userAgent;
  const declared = ch.httpHeaders ?? {};
  for (const name of Object.keys(declared)) {
    const lower = name.toLowerCase();
    if (lower === 'referer' || lower === 'referrer') delete headers.Referer;
    else if (lower === 'user-agent') delete headers['User-Agent'];
    if (declared[name]) headers[name] = declared[name];
  }
  return headers;
}

function streamIdentity(ch: Channel, url: string): string {
  if (!ch.httpHeaders && !ch.extras) return url;
  const headers = channelHttpHeaders(ch);
  const fields = Object.keys(headers)
    .map(name => `header:${name.toLowerCase()}:${headers[name]}`);
  const extras = ch.extras ?? {};
  for (const name of DRM_OPTION_KEYS) {
    if (extras[name]) fields.push(`option:${name}:${extras[name]}`);
  }
  return fields.length ? `${url}\n${fields.sort().join('\n')}` : url;
}

/** What plays: the location plus its effective headers and DRM options.
 *  Unlike channelKey, two entries for one URL that play differently are
 *  different streams; an option playback ignores (caching, reconnect) is not.
 *  Volatile query params are dropped, so a rotated token keeps the identity;
 *  the pipe suffix is kept whole, so its headers still tell entries apart. */
export function channelStreamIdentity(ch: Channel): string {
  // Built from the parsed fields: the location's own query may hold a '|'.
  return streamIdentity(ch, withUrlSuffix(ch, stableStreamUrl(ch.url || '')));
}

/** channelStreamIdentity with the location exactly as written, tokens
 *  included: playlist merging keeps entries that differ only by a token. */
export function channelExactStreamIdentity(ch: Channel): string {
  return streamIdentity(ch, channelIdentityUrl(ch));
}

/** A short hash of channelStreamIdentity, safe to persist: it carries no
 *  header or license value. */
export function channelStreamKey(ch: Channel): string {
  return fnv1a(channelStreamIdentity(ch));
}

/** A short hash of channelExactStreamIdentity: tells apart copies that
 *  differ only by a token, such as one channel on two accounts. */
export function channelExactStreamKey(ch: Channel): string {
  return fnv1a(channelExactStreamIdentity(ch));
}

type PreferenceVod = Pick<VodQueueItem, 'accountId' | 'kind' | 'itemId' | 'watchlistOwner'>;

// Keys per-stream playback choices (audio, subtitles, aspect ratio): the VOD
// item when one plays, else the channel.
export function playbackPreferenceKey(channel: Channel | null, vod: PreferenceVod | null): string {
  if (vod) return `vod:${vod.accountId}:${vod.kind}:${vod.itemId}`;
  return channel ? channelKey(channel) : '';
}

// One aspect-ratio choice covers every episode of a series.
export function aspectPreferenceKey(channel: Channel | null, vod: PreferenceVod | null): string {
  if (vod?.kind === 'episode' && vod.watchlistOwner) {
    return `vod:${vod.accountId}:series:${vod.watchlistOwner.itemId}`;
  }
  return playbackPreferenceKey(channel, vod);
}
