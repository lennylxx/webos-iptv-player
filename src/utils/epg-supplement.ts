import type { Programme } from '../types';
import { EpgTimeIndex } from './epg-time-index';

export function coversGuideWindow(rows: Programme[], from: number, to: number): boolean {
  let covered = from;
  for (const row of rows) {
    if (row.start.getTime() > covered) return false;
    covered = Math.max(covered, row.stop.getTime());
    if (covered >= to) return true;
  }
  return false;
}

// Only fill empty intervals. Never truncate a programme or replace its XMLTV identity.
export function supplementGuide(
  xml: EpgTimeIndex | null, full: Programme[], short: Programme[], offsetMs: number, now: number,
): EpgTimeIndex | null {
  const week = 7 * 86400000;
  let result = xml;
  for (const rows of [full, short]) {
    const extra: Programme[] = [];
    let end = -Infinity;
    for (const row of rows) {
      const start = row.start.getTime() + offsetMs;
      const stop = row.stop.getTime() + offsetMs;
      if (start < now - week || start > now + week || start < end || stop <= start) continue;
      if (result?.intersectingRange(start, stop).length) continue;
      extra.push(offsetMs ? { ...row, start: new Date(start), stop: new Date(stop) } : row);
      end = stop;
    }
    if (extra.length) result = new EpgTimeIndex(result ? result.programmes.concat(extra) : extra);
  }
  return result;
}
