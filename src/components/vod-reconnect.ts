import { CONFIG } from '../config';
import { playedSteadily, reconnectDelayMs } from './reconnect-backoff';

// What a reconnect the app was hidden for carries into the reload on resume.
export interface VodOutage {
  attempts: number;
  position: number;
  target: number | null;
}

// A VOD's reconnect state, apart from live recovery's: the outage window,
// the backoff timer, and whether the movie has really played.
export class VodReconnect {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private since: number | null = null;
  private playingSince: number | null = null;
  private lastTime = -1;
  private lastPosition = 0;
  // A reconnect can fail again before playback advances. Zero is a real seek.
  target: number | null = null;
  attempts = 0;
  // The picture moved forward, not just showed a first frame, which a file
  // the TV then rejects also does.
  advanced = false;
  // A paused movie's connection dropped: it reconnects when the user plays.
  waitsForPlay = false;
  // The backoff ran out while the app was hidden.
  waitsForResume = false;
  // A reconnect reload is in flight; its `playing` ends it.
  reloading = false;

  get pending(): boolean { return this.timer !== null; }
  get inOutage(): boolean { return this.since !== null; }

  // The last position that played, for an element that can no longer say.
  get position(): number { return this.lastPosition; }

  // A timeupdate while the picture plays.
  observeProgress(time: number, now: number): void {
    // A step of a few seconds at most is playback, not a seek.
    const step = time - this.lastTime;
    if (this.lastTime >= 0 && step > 0 && step <= 5) this.advanced = true;
    this.lastTime = time;
    if (time > 0) {
      this.lastPosition = time;
      this.target = null;
    }
    if (this.since !== null && playedSteadily(this.playingSince, now)) this.endOutage();
  }

  // Returns whether this `playing` ends a reconnect reload.
  notePlaying(now: number): boolean {
    this.playingSince = now;
    this.cancel();
    const recovered = this.reloading;
    this.reloading = false;
    return recovered;
  }

  noteWaiting(): void {
    this.playingSince = null;
  }

  noteLoad(reconnect: boolean): void {
    this.cancel();
    this.waitsForPlay = false;
    this.reloading = reconnect;
    this.lastTime = -1;
  }

  // An error starts an outage or continues it; false once its window ran out.
  beginAttempt(now: number): boolean {
    const steady = playedSteadily(this.playingSince, now);
    this.playingSince = null;
    if (this.since === null || steady) {
      this.since = now;
      this.attempts = 0;
    }
    return now - this.since < CONFIG.PLAYER.VOD_RECONNECT_WINDOW_MS;
  }

  schedule(run: () => void): void {
    const delayMs = reconnectDelayMs(this.attempts);
    this.attempts++;
    this.cancel();
    this.timer = setTimeout(() => {
      this.timer = null;
      run();
    }, delayMs);
  }

  waitForPlay(): void {
    this.cancel();
    this.endOutage();
    this.waitsForPlay = true;
  }

  // The outage a reconnect carries through a resume or a parental PIN, or
  // null without one.
  outage(): VodOutage | null {
    if (!this.waitsForResume && !this.pending && !this.waitsForPlay && !this.reloading) return null;
    return { attempts: this.attempts, position: this.lastPosition, target: this.target };
  }

  // Whether the backoff ran out while hidden, so resume reloads now.
  takeResumeReload(): boolean {
    const reload = this.waitsForResume;
    this.waitsForResume = false;
    return reload;
  }

  // A reconnect from resume keeps its backoff, but its window starts now:
  // time spent hidden is no attempt.
  restore(outage: VodOutage, now: number): void {
    this.since = now;
    this.attempts = outage.attempts;
    this.lastPosition = outage.position;
    this.target = outage.target;
    this.advanced = true;
    this.reloading = true;
  }

  cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  reset(): void {
    this.cancel();
    this.endOutage();
    this.playingSince = null;
    this.lastTime = -1;
    this.lastPosition = 0;
    this.target = null;
    this.advanced = false;
    this.waitsForPlay = false;
    this.waitsForResume = false;
    this.reloading = false;
  }

  private endOutage(): void {
    this.since = null;
    this.attempts = 0;
  }
}
