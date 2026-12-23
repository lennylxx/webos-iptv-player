import type { Channel, ParsedPlaylist, PlaylistEntry } from '../types';
import type { StalkerCatalogReply } from '../../shared/stalker';
import { stalkerChannelUrl } from '../utils/stalker-url';
import { stalkerClient, type StalkerClient } from './stalker-client';

/**
 * Where a Stalker channel keeps the portal's own `cmd`. The channel's url is
 * the fixed address from stalker-url.ts; the cmd is what the portal's
 * create_link needs to give a playable link when the channel plays.
 */
export const STALKER_CMD_ATTRIBUTE = 'stalker-cmd';

// A portal's logo is an absolute URL, a root-relative path, or a bare file
// name whose folder differs between portals; a bare name is left out rather
// than guessed at.
function logoUrl(portalUrl: string, logo: string): string {
  if (/^https?:\/\//i.test(logo)) return logo;
  if (logo.charAt(0) === '/') {
    const origin = /^(https?:\/\/[^/]+)/i.exec(portalUrl);
    return origin ? origin[1] + logo : '';
  }
  return '';
}

export function stalkerParsedPlaylist(
  source: PlaylistEntry,
  catalog: StalkerCatalogReply,
  uncategorizedGroup: string,
): ParsedPlaylist {
  const genres = new Map(catalog.genres.map(genre => [genre.id, genre.title]));
  const channels: Channel[] = catalog.channels.map((channel) => ({
    id: channel.epgId || channel.id,
    name: channel.name,
    logo: logoUrl(source.url, channel.logo),
    group: genres.get(channel.genreId) || uncategorizedGroup,
    url: stalkerChannelUrl(source.id, channel.id),
    extras: null,
    sourceAttributes: { [STALKER_CMD_ATTRIBUTE]: channel.cmd },
    playlistIds: [],
    catchup: '',
    catchupSource: '',
    catchupDays: 0,
    ...(channel.number > 0 ? { channelNumber: channel.number } : {}),
  }));
  return {
    channels,
    groups: Array.from(new Set(channels.map(channel => channel.group))),
    epgUrl: '',
    epgUrls: [],
    headerAttributes: {},
    format: 'unknown',
    issues: [],
  };
}

/** Loads a Stalker source's channels; the error names the reason, never the portal or MAC. */
export async function loadStalkerCatalog(
  source: PlaylistEntry,
  uncategorizedGroup: string,
  client: StalkerClient = stalkerClient,
): Promise<ParsedPlaylist> {
  if (!source.stalker) throw new Error('Stalker source has no MAC address');
  const result = await client.catalog({ portalUrl: source.url, mac: source.stalker.mac });
  if (!result.ok) throw new Error('Stalker portal request failed: ' + result.reason);
  return stalkerParsedPlaylist(source, result.value, uncategorizedGroup);
}
