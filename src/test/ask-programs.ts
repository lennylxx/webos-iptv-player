import type { AskFilter } from '../services/ask-search/ask-query';
import {
  collectPrograms, matchPrograms, narrowsPrograms, rankPrograms, type AskProgram, type ProgramSource,
} from '../services/ask-search/execute';
import type { TimeWindow } from '../services/ask-search/time-window';

// Run the page's sliced search synchronously for unit tests and worker comparisons.
export function askPrograms(
  source: ProgramSource,
  filter: AskFilter,
  windows: TimeWindow[] | null,
  now: number,
  limit: number,
): AskProgram[] | null {
  if (!narrowsPrograms(filter, windows)) return null;
  const collector = collectPrograms(source, filter, windows);
  while (!collector.step()) { /* collect every channel */ }
  const matcher = matchPrograms(collector.candidates, filter.keywords);
  while (!matcher.step()) { /* match every chunk */ }
  return rankPrograms(collector.candidates, matcher.matched, filter, now, limit);
}
