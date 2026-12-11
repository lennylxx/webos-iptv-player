import type { Channel, PlaylistEntry } from '../types';
import { parseStalkerChannelUrl } from '../utils/stalker-url';
import { STALKER_CMD_ATTRIBUTE } from './stalker-playlist';
import { stalkerClient, type StalkerClient } from './stalker-client';
import { createLogger } from '../utils/logger';
import { cmdShape } from '../../shared/stalker-shape';

const log = createLogger('StalkerPlayback');

/**
 * `reason` is a short code for the log: the service's errorCode, or one of
 * bad_address, no_cmd, no_account. `permanent` means asking again cannot help
 * until the user changes something (a bad MAC, an https portal, a channel the
 * portal gives no link for), so the player should not keep reconnecting.
 */
export type StalkerLinkOutcome =
  | { ok: true; url: string }
  | { ok: false; reason: string; permanent: boolean };

const PERMANENT_REASONS = [
  'bad_address',
  'no_cmd',
  'no_account',
  'bad_mac',
  'bad_portal',
  'bad_request',
  'https_unsupported',
  'no_link',
  'denied',
];

function failed(reason: string): StalkerLinkOutcome {
  return { ok: false, reason: reason, permanent: PERMANENT_REASONS.indexOf(reason) >= 0 };
}

/**
 * The playable link for a Stalker channel address, asked of its portal now:
 * the portal's links are short-lived, so none is kept. `channel` is the one
 * being played, which holds the portal's `cmd`; `playlists` holds the account
 * with the portal address and MAC.
 */
export async function resolveStalkerLink(
  channel: Pick<Channel, 'url' | 'sourceAttributes'> | null,
  url: string,
  playlists: readonly PlaylistEntry[],
  client: StalkerClient = stalkerClient,
): Promise<StalkerLinkOutcome> {
  const address = parseStalkerChannelUrl(url);
  if (!address) return failed('bad_address');
  const own = channel ? parseStalkerChannelUrl(channel.url) : null;
  const sameChannel = !!own && own.playlistId === address.playlistId && own.channelId === address.channelId;
  const cmd = sameChannel ? channel?.sourceAttributes?.[STALKER_CMD_ATTRIBUTE] ?? '' : '';
  if (!cmd) return failed('no_cmd');
  const account = playlists.find(item =>
    item.id === address.playlistId && item.source === 'stalker' && !!item.stalker);
  if (!account || !account.stalker) return failed('no_account');
  const result = await client.link({ portalUrl: account.url, mac: account.stalker.mac }, cmd);
  if (!result.ok) return failed(result.reason);
  // Shapes only: never the portal, MAC, token, or channel.
  log.info('Stalker link resolved', 'event=stalker.link.resolved', `via=${result.value.via ?? 'unknown'}`,
    `cmd=${cmdShape(cmd)}`, `link=${cmdShape(result.value.url)}`);
  return { ok: true, url: result.value.url };
}
