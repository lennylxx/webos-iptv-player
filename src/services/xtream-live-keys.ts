import type { Channel, PlaylistEntry } from '../types';
import { bindChannelKey, channelUrlKey, fnv1a, channelIdentityUrl, stableStreamUrl } from '../utils/channel-identity';
import { normalizeXtreamBaseUrl, xtreamCredentialsFromLiveUrl } from '../utils/xtream-url';
import { explicitQueryStreamId } from '../utils/xtream-live-match';

interface OriginalAccount {
  id: string;
  portal: string;
  portalLength: number;
  live: number;
  bare: number;
  checkedAt?: number;
}

export interface LiveKeys {
  pending?: { accounts: OriginalAccount[]; keys: string[] };
}

export function initialLiveKeys(sources: PlaylistEntry[], keys: Set<string>): LiveKeys {
  const accounts: OriginalAccount[] = [];
  for (const source of sources) {
    if (source.source !== 'xtream' || !source.xtream) continue;
    const base = normalizeXtreamBaseUrl(source.url);
    const { username, password } = source.xtream;
    // An inactive account can change before its first load. Keep the old
    // URL hash prefix, not a second copy of the credentials.
    const path = `${encodeURIComponent(username)}/${encodeURIComponent(password)}/`;
    accounts.push({
      id: source.id,
      portal: fnv1a(base),
      portalLength: base.length,
      live: parseInt(fnv1a(base + '/live/' + path), 16),
      bare: parseInt(fnv1a(base + '/' + path), 16),
    });
  }
  return accounts.length && keys.size
    ? { pending: { accounts, keys: Array.from(keys) } } : {};
}

export function addressStreamId(ch: Channel, account: PlaylistEntry): string | undefined {
  const parsed = xtreamCredentialsFromLiveUrl(ch.url, account.url);
  if (!parsed || !/^\d+$/.test(parsed.streamId)) return undefined;
  const { username, password } = parsed.credentials;
  return username === account.xtream?.username && password === account.xtream.password
    ? parsed.streamId : undefined;
}

export function bindLiveChannel(
  ch: Channel, account: PlaylistEntry, pending: ReadonlySet<string> | undefined,
  matches: ReadonlyMap<string, string[]>,
): string | undefined {
  if (!ch.playlistIds.includes(account.id)) return;
  const id = ch.liveStreamId || addressStreamId(ch, account);
  if (!id || !/^\d+$/.test(id)) return;
  if (ch.liveStreamId && ch.playlistIds.length > 1) ch.liveAccountId = account.id;
  const old = pending?.size ? channelUrlKey(ch) : undefined;
  const stable = 'xc:' + encodeURIComponent(account.id) + ':' + id;
  bindChannelKey(ch, stable, matches.get(stable) ?? (old && pending?.has(old) ? [old] : undefined));
  return stable;
}

export function ownedByOtherAccount(url: string, id: string, accounts: readonly OriginalAccount[]): boolean {
  const path = url.split(/[?|]|%7c/i, 1)[0];
  const prefix = parseInt(fnv1a(path.slice(0, path.lastIndexOf('/') + 1)), 16);
  return accounts.some(other => other.id !== id && (other.live === prefix || other.bare === prefix));
}

export function originalKeys(
  ch: Channel, id: string, account: OriginalAccount, keys: Set<string>,
  accounts: readonly OriginalAccount[] = [account],
): string[] {
  const url = stableStreamUrl(channelIdentityUrl(ch));
  const exact = fnv1a(url);
  const at = url.search(/[?|]|%7c/i);
  const path = at < 0 ? url : url.slice(0, at);
  const suffix = url.slice(path.length);
  const candidates = [fnv1a(id + '.ts' + suffix, account.live), fnv1a(id + '.m3u8' + suffix, account.live),
    fnv1a(id + suffix, account.live), fnv1a(id + suffix, account.bare)];
  // A standard address after an edit may belong to a different original account.
  const livePath = /\/live\/[^/]+\/[^/]+\/\d+(?:\.ts|\.m3u8)?$/i.test(path);
  const end = account.portalLength;
  const portalQuery = keys.has(exact) && ch.url.includes('?') && (path.length === end || path[end] === '/')
    && fnv1a(path.slice(0, end)) === account.portal && explicitQueryStreamId(ch.url) === id;
  if (ch.liveStreamId === id && (ch.xtreamDirect || portalQuery)) {
    if (!ownedByOtherAccount(path, account.id, accounts)) {
      candidates.push(exact);
      if (ch.xtreamDirect && livePath) {
        const stem = path.replace(/\.(ts|m3u8)$/i, '');
        candidates.push(fnv1a(stem + '.ts' + suffix), fnv1a(stem + '.m3u8' + suffix));
      }
    }
  }
  if (candidates.includes(exact)) candidates.unshift(exact);
  return candidates.filter(key => keys.has(key));
}
