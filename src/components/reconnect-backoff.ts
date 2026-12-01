import { CONFIG } from '../config';

// The wait before reconnect attempt `attempt` (0-based), live or VOD:
// 2 s, 4 s, 8 s, then the 15 s cap.
export function reconnectDelayMs(attempt: number): number {
  return Math.min(
    CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS * Math.pow(2, Math.min(attempt, 10)),
    CONFIG.PLAYER.LIVE_RECONNECT_MAX_DELAY_MS,
  );
}

// Playback that has run this long since `since` ends an outage.
export function playedSteadily(since: number | null, now: number): boolean {
  return since !== null && now - since >= CONFIG.PLAYER.LIVE_RECONNECT_STABLE_MS;
}
