import { CONFIG } from '../config';
import { dvrWindow, type DvrWindow } from '../utils/dvr';

// A live stream's timeshift window and clock: whether the element holds a
// DVR window, the wall-clock time of its live edge, how far a stream too
// short to timeshift plays behind live, and how long a window the channel's
// live stream last had.
export class LiveDvrClock {
  // A window that reached the DVR floor stays a DVR window until it shrinks
  // well below it, so one that rides the floor doesn't flip the OSD.
  private kept = false;
  // When the live edge last moved: a sliding window's end steps a segment at
  // a time, so wall-clock times count from then rather than from now.
  private edgeSeen: { end: number; at: number } | null = null;
  // How far a live stream too short to timeshift plays behind live: the time
  // it spent paused since it last joined live, counting a pause still on.
  private lagMs = 0;
  private pausedAt: number | null = null;
  // How long a DVR window the channel's live stream last had, so a start
  // over that comes within it carries on there.
  private lastWindow: { key: string; length: number } | null = null;

  window(el: HTMLVideoElement): DvrWindow | null {
    const floor = CONFIG.PLAYER.DVR_MIN_WINDOW * (this.kept ? CONFIG.PLAYER.DVR_KEEP_RATIO : 1);
    const win = dvrWindow(el.seekable, el.duration, floor);
    this.kept = !!win;
    return win;
  }

  dropWindow(): void {
    this.kept = false;
  }

  // The wall-clock time of a window ending at `end`. An edge held still too
  // long while playing no longer marks now.
  edgeAt(end: number, playing: boolean): number {
    const now = Date.now();
    const seen = this.edgeSeen;
    const held = playing && seen && now - seen.at > CONFIG.PLAYER.DVR_EDGE_HOLD * 1000;
    if (seen && !held && seen.end === end && seen.at <= now) return seen.at;
    this.edgeSeen = { end, at: now };
    return now;
  }

  forgetEdge(): void {
    this.edgeSeen = null;
  }

  // Paused at all, it plays behind.
  lag(): number {
    if (this.pausedAt === null) return this.lagMs;
    return Math.max(1, this.lagMs + Date.now() - this.pausedAt);
  }

  // How far behind live the OSD shows: any while paused, and once playing,
  // only past the live edge's tolerance, as the phone counts it.
  behindShown(): number {
    if (this.pausedAt !== null) return this.lag();
    return this.lagMs > CONFIG.PLAYER.DVR_LIVE_EDGE * 1000 ? this.lagMs : 0;
  }

  isPaused(): boolean {
    return this.pausedAt !== null;
  }

  pause(): void {
    this.pausedAt = Date.now();
  }

  resume(): void {
    if (this.pausedAt === null) return;
    this.lagMs += Date.now() - this.pausedAt;
    this.pausedAt = null;
  }

  joinLive(): void {
    this.lagMs = 0;
    this.pausedAt = null;
  }

  rememberWindow(key: string, length: number): void {
    this.lastWindow = { key, length };
  }

  // Whether the channel's live DVR window, as last seen, reaches this far behind now.
  holds(key: string, behind: number): boolean {
    const dvr = this.lastWindow;
    return !!dvr && dvr.key === key && behind < dvr.length - CONFIG.PLAYER.START_OVER_LIVE_GAP;
  }
}

export function oldestDvrTarget(win: DvrWindow): number {
  const liveEdge = win.end - CONFIG.PLAYER.DVR_GO_LIVE_PAD;
  return Math.min(liveEdge, win.start + Math.min(
    CONFIG.PLAYER.DVR_OLDEST_PAD,
    win.length / 2,
  ));
}

export function liveStartTarget(win: DvrWindow): number {
  return win.end - CONFIG.PLAYER.DVR_GO_LIVE_PAD;
}
