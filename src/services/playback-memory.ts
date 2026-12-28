import { CONFIG } from '../config';
import { isWebOS, isWebOSBefore6 } from '../utils/platform';

const KEY = CONFIG.STORAGE_PREFIX + 'playback_start';
const RECENT_MS = 10 * 60 * 1000;

// An interrupted startup is only a hint. Never store the stream or change the
// viewer's autoplay preference, even after repeated unexpected exits.
export class PlaybackMemory {
  channels = 0;
  recovery = false;
  private previous = 0;
  private marked = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  compact(): boolean {
    return isWebOS() && (this.recovery || isWebOSBefore6() || this.channels >= CONFIG.PLAYER.COMPACT_CHANNELS);
  }

  beginSession(): void {
    if (!isWebOS()) return;
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return;
      localStorage.removeItem(KEY);
      const { time, count } = JSON.parse(raw) as { time: number; count: number };
      const age = Date.now() - time;
      if (!Number.isFinite(time) || age < 0 || age > RECENT_MS) return;
      this.recovery = count === 2;
      this.previous = count === 1 ? 1 : 0;
    } catch { /* Optional on TVs with unavailable storage. */ }
  }

  start(): void {
    if (!isWebOS()) return;
    this.waiting();
    try {
      localStorage.setItem(KEY, JSON.stringify({ time: Date.now(), count: this.previous + 1 }));
      this.marked = true;
    } catch { /* Never evict user data to make room for a hint. */ }
  }

  playing(): void {
    if (!this.marked || this.timer !== null) return;
    this.timer = setTimeout(() => this.finish(), CONFIG.PLAYER.PROBE_DELAY_MS);
  }

  waiting(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  finish(): void {
    this.waiting();
    if (!this.marked) return;
    this.previous = 0;
    this.marked = false;
    try { localStorage.removeItem(KEY); } catch { /* Best effort. */ }
  }
}

export const playbackMemory = new PlaybackMemory();
