import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  formatTime,
  formatDayLabel,
  displayDayKey,
  startOfDisplayDay,
  addDisplayDays,
  formatPosition,
  formatDuration,
  isNow,
  getProgress,
  setDisplayTz,
  startOfDisplayHalfHour,
} from './time';

// Display state is module-global; keep tests in the default 'device' mode.
afterEach(() => {
  setDisplayTz('device', null);
});

describe('feed time mode', () => {
  // 00:17 at +0100 is 23:17 UTC the previous day.
  const d = new Date('2024-03-09T23:17:00Z');

  it('formatTime renders the feed wall clock, not the device clock', () => {
    setDisplayTz('feed', 60);
    expect(formatTime(d)).toBe('00:17');
  });

  it('formatDayLabel and displayDayKey use the feed day', () => {
    setDisplayTz('feed', 60);
    expect(displayDayKey(d)).toBe('2024-03-10');
    expect(formatDayLabel(d)).toEqual({ weekday: 'Sun', date: '03/10' });
  });

  it('startOfDisplayDay floors to feed midnight and addDisplayDays steps 24h', () => {
    setDisplayTz('feed', 60);
    const dayStart = startOfDisplayDay(d);
    // 2024-03-10 00:00 +0100 == 2024-03-09 23:00 UTC
    expect(dayStart.getTime()).toBe(Date.parse('2024-03-09T23:00:00Z'));
    expect(addDisplayDays(dayStart, 1).getTime()).toBe(Date.parse('2024-03-10T23:00:00Z'));
    expect(displayDayKey(dayStart)).toBe('2024-03-10');
  });

  it('startOfDisplayHalfHour floors to the feed wall clock, even off the hour', () => {
    setDisplayTz('feed', 345);
    // 10:20 at +0545 floors to 10:00 at +0545 == 04:15 UTC.
    expect(startOfDisplayHalfHour(Date.parse('2024-03-10T04:35:00Z'))).toBe(Date.parse('2024-03-10T04:15:00Z'));
    expect(formatTime(new Date(startOfDisplayHalfHour(Date.parse('2024-03-10T04:50:00Z'))))).toBe('10:30');
  });

  it('falls back to device rendering when no feed offset is known', () => {
    setDisplayTz('feed', null);
    // With no offset, feed mode must render exactly as the device would.
    expect(formatTime(d)).toBe(
      `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
    );
    expect(displayDayKey(d)).toBe(
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
    );
  });
});

describe('startOfDisplayHalfHour in device mode', () => {
  let savedTz: string | undefined;
  beforeEach(() => { savedTz = process.env.TZ; });
  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });
  const floor = (iso: string): string => new Date(startOfDisplayHalfHour(Date.parse(iso))).toISOString();

  it('floors each occurrence of a repeated DST hour on its own', () => {
    process.env.TZ = 'America/New_York';
    expect(floor('2024-11-03T05:40:00Z')).toBe('2024-11-03T05:30:00.000Z');
    expect(floor('2024-11-03T06:40:00Z')).toBe('2024-11-03T06:30:00.000Z');
    expect(floor('2024-11-03T06:10:00Z')).toBe('2024-11-03T06:00:00.000Z');
    expect(floor('2024-03-10T07:10:00Z')).toBe('2024-03-10T07:00:00.000Z');
    expect(floor('2024-03-10T06:59:00Z')).toBe('2024-03-10T06:30:00.000Z');
  });

  it('lands on :00 and :30 in zones off the hour', () => {
    process.env.TZ = 'Asia/Kathmandu';
    expect(floor('2024-03-10T04:35:00Z')).toBe('2024-03-10T04:15:00.000Z');
    process.env.TZ = 'Asia/Kolkata';
    expect(floor('2024-03-10T04:35:00Z')).toBe('2024-03-10T04:30:00.000Z');
  });
});

describe('formatTime', () => {
  it('zero-pads hours and minutes (local time)', () => {
    expect(formatTime(new Date(2024, 0, 1, 9, 5))).toBe('09:05');
    expect(formatTime(new Date(2024, 0, 1, 23, 59))).toBe('23:59');
  });

  // Regression for the webOS "24:30" bug: midnight must render as 00:xx, never 24:xx.
  // (toLocaleTimeString with the h24 hour cycle used to emit "24:00" at midnight.)
  it('renders midnight as 00:xx, never 24:xx', () => {
    expect(formatTime(new Date(2024, 0, 2, 0, 0))).toBe('00:00');
    expect(formatTime(new Date(2024, 0, 2, 0, 30))).toBe('00:30');
  });
});

describe('formatPosition', () => {
  it('formats a position under an hour as m:ss', () => {
    expect(formatPosition(0)).toBe('0:00');
    expect(formatPosition(65)).toBe('1:05');
    expect(formatPosition(1810)).toBe('30:10');
  });

  it('includes hours past 60 minutes and zero-pads minutes', () => {
    expect(formatPosition(3905)).toBe('1:05:05');
  });

  it('floors fractional seconds and clamps negatives to 0:00', () => {
    expect(formatPosition(9.9)).toBe('0:09');
    expect(formatPosition(-5)).toBe('0:00');
  });
});

describe('formatDuration', () => {
  it('formats sub-hour durations as minutes only', () => {
    expect(formatDuration(5 * 60000)).toBe('5m');
    expect(formatDuration(0)).toBe('0m');
  });

  it('formats hour-plus durations with hours and minutes', () => {
    expect(formatDuration(65 * 60000)).toBe('1h 5m');
    expect(formatDuration(120 * 60000)).toBe('2h 0m');
  });
});

describe('isNow / getProgress', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-06-01T12:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('isNow is true only when now is within [start, stop)', () => {
    const now = Date.now();
    expect(isNow(new Date(now - 1000), new Date(now + 1000))).toBe(true);
    expect(isNow(new Date(now + 1000), new Date(now + 2000))).toBe(false);
    expect(isNow(new Date(now - 2000), new Date(now))).toBe(false); // stop == now is exclusive
  });

  it('getProgress returns a clamped 0..1 fraction', () => {
    const now = Date.now();
    expect(getProgress(new Date(now - 50), new Date(now + 50))).toBeCloseTo(0.5, 5);
    expect(getProgress(new Date(now + 100), new Date(now + 200))).toBe(0); // not started
    expect(getProgress(new Date(now - 200), new Date(now - 100))).toBe(1); // finished
  });

  it('getProgress returns 0 for a non-positive duration', () => {
    const now = Date.now();
    expect(getProgress(new Date(now), new Date(now))).toBe(0);
  });
});
