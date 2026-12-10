/**
 * A Stalker channel's address inside the app: `stalker://<playlist id>/<channel id>`.
 *
 * A portal's own link for a channel is short-lived (create_link answers a new
 * token each time), and a channel's favorites, history, and customizations key
 * on its URL. So the channel keeps this fixed address, and the real link is
 * asked for from the portal each time the channel plays.
 */

const SCHEME = 'stalker://';
// encodeURIComponent leaves no '/', '?' or '#' in the channel id.
const ADDRESS = /^stalker:\/\/([A-Za-z0-9_-]+)\/([^/?#]+)$/;

export interface StalkerChannelAddress {
  playlistId: string;
  channelId: string;
}

export function stalkerChannelUrl(playlistId: string, channelId: string): string {
  return SCHEME + playlistId + '/' + encodeURIComponent(channelId);
}

export function parseStalkerChannelUrl(url: string): StalkerChannelAddress | null {
  const match = ADDRESS.exec(url);
  if (!match) return null;
  try {
    return { playlistId: match[1], channelId: decodeURIComponent(match[2]) };
  } catch {
    return null;
  }
}

export function isStalkerChannelUrl(url: string): boolean {
  return ADDRESS.test(url);
}
