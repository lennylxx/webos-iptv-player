// Start over: the program on air on a catch-up channel, played from its
// archive since its start while it is still on air.

import type { CatchupInfo, Channel, Programme } from '../types';
import { catchupStartsOver } from '../utils/catchup-url';
import { EpgService } from './epg-service';
import { XtreamArchiveService } from './xtream-archive';

/** Whether the channel's archive can play this program, on air at `now`, from its start. */
export function canStartOver(channel: Channel, programme: Programme, now = Date.now()): boolean {
  const start = programme.start.getTime();
  return start <= now && programme.stop.getTime() > now && catchupStartsOver(channel)
    && XtreamArchiveService.isAvailable(channel, start, now, programme.catchupId, true);
}

/** The program on air on the channel when it can be started over. */
export function startOverProgramme(channel: Channel, now = Date.now()): Programme | null {
  if (!catchupStartsOver(channel)) return null;
  const id = EpgService.findChannelId(channel, true);
  const programme = id ? EpgService.getNowPlaying(id) : null;
  return programme && canStartOver(channel, programme, now) ? programme : null;
}

/** The catch-up that plays the program on air from `resumeSecs` seconds in. */
export function startOverCatchup(channel: Channel, programme: Programme, resumeSecs = 0): CatchupInfo {
  return {
    start: Math.floor(programme.start.getTime() / 1000),
    end: Math.floor(programme.stop.getTime() / 1000),
    title: programme.title,
    description: programme.description || '',
    icon: programme.icon || '',
    ...(programme.catchupId ? { catchupId: programme.catchupId } : {}),
    epgSourceUrl: EpgService.getSourceUrl(channel) ?? undefined,
    ...(resumeSecs > 0 ? { resumeSecs } : {}),
  };
}
