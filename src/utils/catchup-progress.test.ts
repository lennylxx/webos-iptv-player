import { describe, expect, it } from 'vitest';
import type { CatchupProgressEntry } from '../types';
import { findCatchupProgress, isSameCatchupProgramme } from './catchup-progress';

const entry = (over: Partial<CatchupProgressEntry> = {}): CatchupProgressEntry => ({
  channelKey: 'ch1',
  progStart: 1_000,
  progEnd: 2_000,
  title: 'Program Alpha',
  catchupId: 'p1',
  position: 600,
  duration: 3_600,
  updatedAt: 1_500,
  completed: false,
  ...over,
});

describe('isSameCatchupProgramme', () => {
  it('tells programs sharing a start apart by catch-up id or title', () => {
    expect(isSameCatchupProgramme(entry(), { start: 1_000, title: 'Program Bravo', catchupId: 'p2' })).toBe(false);
    expect(isSameCatchupProgramme(entry(), { start: 1_000, title: 'Program Bravo' })).toBe(false);
    expect(isSameCatchupProgramme(entry({ catchupId: undefined }), { start: 1_000, title: 'Program Bravo', catchupId: 'p1' }))
      .toBe(false);
    expect(isSameCatchupProgramme(entry(), { start: 2_000, title: 'Program Alpha', catchupId: 'p1' })).toBe(false);
  });

  it('matches by catch-up id even when the title changed', () => {
    expect(isSameCatchupProgramme(entry(), { start: 1_000, title: 'Program Alpha 2', catchupId: 'p1' })).toBe(true);
  });

  it('matches by title even when the catch-up id changed', () => {
    expect(isSameCatchupProgramme(entry(), { start: 1_000, title: 'Program Alpha', catchupId: 'p2' })).toBe(true);
    expect(isSameCatchupProgramme(entry({ catchupId: '' }), { start: 1_000, title: 'Program Alpha', catchupId: '' })).toBe(true);
  });

  it('keeps matching an entry saved without a title or id', () => {
    const legacy = entry({ title: undefined, catchupId: undefined });
    expect(isSameCatchupProgramme(legacy, { start: 1_000, title: 'Program Bravo', catchupId: 'p2' })).toBe(true);
  });

  it('treats a blank title on either side as unknown', () => {
    expect(isSameCatchupProgramme(entry({ title: '' }), { start: 1_000, title: 'Program Bravo', catchupId: 'p2' })).toBe(true);
    expect(isSameCatchupProgramme(entry({ title: '  ' }), { start: 1_000, title: 'Program Bravo', catchupId: 'p2' })).toBe(true);
    expect(isSameCatchupProgramme(entry(), { start: 1_000, title: '', catchupId: 'p2' })).toBe(true);
    expect(isSameCatchupProgramme(entry(), { start: 1_000, title: ' ', catchupId: 'p2' })).toBe(true);
  });

  it('ignores a changed end time', () => {
    const entries = [entry({ progEnd: 9_000 })];
    expect(findCatchupProgress(entries, { start: 1_000, title: 'Program Alpha', catchupId: 'p1' })).toBe(entries[0]);
  });
});
