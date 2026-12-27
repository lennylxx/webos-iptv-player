import type { Channel } from '../types';
import { catchupNeedsId, hasCatchup } from '../utils/catchup-url';
import { XtreamEpg, type Prefetch } from './xtream-epg';

export { archiveCacheSizeForTests } from './xtream-epg';

type Availability = Map<number, boolean> | null;

function cached(channel: Channel, now = Date.now()): Availability | undefined {
  if (!channel.catchupAccountId || !channel.catchupStreamId) return null;
  return XtreamEpg.cached(channel, 'archive', now)?.availability;
}

async function load(channel: Channel, prefetch?: Prefetch): Promise<Availability> {
  if (!channel.catchupAccountId || !channel.catchupStreamId) return null;
  return (await XtreamEpg.load(channel, 'archive', prefetch))?.availability ?? null;
}

function matchingAvailability(starts: Map<number, boolean>, startSeconds: number): boolean | undefined {
  for (let offset = -60; offset <= 60; offset++) {
    const available = starts.get(startSeconds + offset);
    if (available !== undefined) return available;
  }
  return undefined;
}

export const XtreamArchiveService = {
  getCached: cached,
  load,

  /** `onAir`: the program is still airing, so a listing's "no archive" may
   *  only mean it is still being recorded; it counts as unknown. */
  isAvailable(channel: Channel, startMs: number, now = Date.now(), catchupId?: string, onAir = false): boolean {
    if (!hasCatchup(channel)) return false;
    if (!catchupId && catchupNeedsId(channel)) return false;
    if (channel.catchupDays > 0 && startMs < now - channel.catchupDays * 86400000) return false;
    const availability = cached(channel, now);
    if (availability === undefined || availability === null) return true;
    return onAir || matchingAvailability(availability, Math.floor(startMs / 1000)) !== false;
  },

  clear: XtreamEpg.clear,
};
