import type { CatchupInfo, CatchupProgressEntry } from '../types';

/** The programme a catch-up progress lookup is for. */
export interface CatchupProgramme {
  start: number;
  title?: string;
  catchupId?: string;
}

// Progress is stored per channel and start, so programmes sharing a start
// share a slot; an entry counts only for the programme it was saved from,
// told by its catch-up id or its title. An entry or programme without a
// title can't tell, and keeps the resume.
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
