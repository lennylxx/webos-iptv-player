import { CONFIG } from '../config';
import { createLogger } from '../utils/logger';
import { isSourceEnabled } from '../utils/playlist';
import { PlaylistService } from './playlist-service';
import { StorageService } from './storage-service';

const log = createLogger('PlaylistRefresher');

export interface PlaylistRefreshHost {
  // Bumped by each loadData(), which supersedes a refresh begun before it.
  loadGeneration(): number;
  loading(): boolean;
  sourceIds(): string;
  // Commits the refreshed channels; resolves false once superseded.
  apply(superseded: () => boolean): Promise<boolean>;
}

// The channel list's timed background refreshes, and how one gives way to
// a loadData() that starts while it runs.
export class PlaylistRefresher {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private intervalMs: number | null | undefined;
  private promise: Promise<void> | null = null;
  // The loadData() generation the running background refresh started under.
  private generation = -1;
  // The background refresh's playlist part, without its guide tail.
  private listPromise: Promise<void> | null = null;
  private abort: AbortController | null = null;
  private sources = '';

  constructor(private readonly host: PlaylistRefreshHost) {}

  stop(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.intervalMs = undefined;
  }

  schedule(force = false, delayOverride?: number): void {
    const intervalMs = StorageService.getPlaylistRefreshIntervalMs();
    const shouldRun = intervalMs !== null
      && StorageService.getPlaylists().some(isSourceEnabled);
    if (!force
      && this.intervalMs === intervalMs
      && ((shouldRun && this.timer !== null)
        || (!shouldRun && this.timer === null))) {
      return;
    }
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.intervalMs = intervalMs;
    if (!shouldRun || intervalMs === null) return;
    const delayMs = delayOverride ?? PlaylistService.getNextRefreshDelayMs(intervalMs);
    this.timer = setTimeout(() => {
      this.timer = null;
      // A running loadData() replaces the channels and reschedules when done.
      if (this.host.loading()) return;
      void this.queue();
    }, delayMs);
  }

  // A load of other sources stops the running refresh, which then never
  // commits; a load of the same sources gets its playlist part to wait out.
  yieldTo(sources: string): Promise<void> | null {
    if (this.abort !== null && this.sources !== sources) {
      this.abort.abort();
      return null;
    }
    return this.listPromise;
  }

  private queue(): Promise<void> {
    // One a newer load stopped or replaced would end without refreshing.
    if (this.promise && this.generation === this.host.loadGeneration()) {
      return this.promise;
    }
    this.generation = this.host.loadGeneration();
    const promise: Promise<void> = this.run()
      .then((owned) => {
        if (this.promise === promise) this.promise = null;
        // Otherwise the load that stopped or replaced it owns the schedule.
        if (owned) {
          const intervalMs = StorageService.getPlaylistRefreshIntervalMs();
          // A list that no source answered for is still due, so only the retry wait holds it.
          this.schedule(true, intervalMs === null ? undefined : Math.min(intervalMs,
            Math.max(PlaylistService.getNextRefreshDelayMs(intervalMs), CONFIG.PLAYLIST_REFRESH_RETRY_MS)));
        }
      });
    this.promise = promise;
    return promise;
  }

  // Resolves false once a loadData() begun meanwhile has taken over.
  private async run(): Promise<boolean> {
    const generation = this.host.loadGeneration();
    // A loadData() begun meanwhile owns the guide, its schedule, and the views.
    const superseded = (): boolean => generation !== this.host.loadGeneration();
    try {
      if (!StorageService.getPlaylists().some(isSourceEnabled)) return true;
      const abort = new AbortController();
      this.abort = abort;
      this.sources = this.host.sourceIds();
      const list = PlaylistService.refresh(undefined, { preserveOnFailure: true, signal: abort.signal });
      const listSettled = list.then(() => undefined, () => undefined);
      this.listPromise = listSettled;
      try {
        await list;
      } finally {
        // A refresh started after this one was stopped holds these now.
        if (this.listPromise === listSettled) this.listPromise = null;
        if (this.abort === abort) this.abort = null;
      }
      // Stopped for a load of other sources, which owns the channels now.
      if (abort.signal.aborted) return false;
      return await this.host.apply(superseded);
    } catch (err) {
      log.error('Automatic playlist refresh failed:', err);
      return !superseded();
    }
  }
}
