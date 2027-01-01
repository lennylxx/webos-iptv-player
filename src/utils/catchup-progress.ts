import type { CatchupInfo, CatchupProgressEntry } from '../types';

/** The programme a catch-up progress lookup is for. */
export interface CatchupProgramme {
  start: number;
  title?: string;
  catchupId?: string;
}

// Legacy entries without a title cannot tell programs apart and keep the resume.
export function isSameCatchupProgramme(
  entry: Pick<CatchupProgressEntry, 'progStart' | 'title' | 'catchupId'>,
  programme: CatchupProgramme,
): boolean {
  if (entry.progStart !== programme.start) return false;
  if (entry.catchupId && programme.catchupId && entry.catchupId === programme.catchupId) return true;
  const saved = entry.title?.trim();
  const title = programme.title?.trim();
  return !saved || !title || saved === title;
}

export function savedProgramme(entry: CatchupProgressEntry): CatchupProgramme {
  return { start: entry.progStart, title: entry.title, catchupId: entry.catchupId };
}

export function recentCatchupKey(entry: CatchupProgressEntry): string {
  const identity = entry.catchupId ? 'id:' + entry.catchupId : 'title:' + (entry.title ?? '');
  return `recent:catchup:${entry.channelKey}:${entry.progStart}:${JSON.stringify(identity)}`;
}

export function replayProgramme(info: CatchupInfo): CatchupProgramme {
  return { start: info.start * 1000, title: info.title, catchupId: info.catchupId };
}

// Rebuilds fill slots in order. Keep the original key for the first program.
export function catchupSlot(entries: Record<string, CatchupProgressEntry>, entry: CatchupProgressEntry): string {
  const base = `${entry.channelKey}|${entry.progStart}`;
  let slot = base;
  for (let i = 1; entries[slot] && !isSameCatchupProgramme(entries[slot], savedProgramme(entry)); i++) {
    slot = `${base}|${i}`;
  }
  return slot;
}

// Unlike a historical resume entry, two currently listed IDs must not alias.
export function sameReplay(current: CatchupInfo | undefined, next: Pick<CatchupInfo, 'start' | 'title' | 'catchupId'> | undefined): boolean {
  if (!current || !next) return current === next;
  if (current.start !== next.start) return false;
  if (current.catchupId && next.catchupId) return current.catchupId === next.catchupId;
  return current.title.trim() === next.title.trim();
}

export function findCatchupProgress(
  entries: readonly CatchupProgressEntry[],
  programme: CatchupProgramme,
): CatchupProgressEntry | undefined {
  return entries.find(entry => isSameCatchupProgramme(entry, programme));
}

export function catchupProgramme(programme: { start: Date; title: string; catchupId?: string }): CatchupProgramme {
  return {
    start: programme.start.getTime(),
    title: programme.title,
    ...(programme.catchupId ? { catchupId: programme.catchupId } : {}),
  };
}
