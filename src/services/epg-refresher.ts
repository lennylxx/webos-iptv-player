import { CONFIG } from '../config';
import type { Channel, EpgSource } from '../types';
import { afterNextPaint } from '../utils/dom';
import { createLogger } from '../utils/logger';
import { EpgService } from './epg-service';
import { PlaylistService } from './playlist-service';
import { StorageService } from './storage-service';

const log = createLogger('EpgRefresher');

// The guide's timed refreshes and the reloads a channel edit needs.
export class EpgRefresher {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private intervalMs: number | null | undefined;
  private channelReloadTimer: ReturnType<typeof setTimeout> | null = null;
  // Bumped to abandon a startup guide restore still waiting for the first paint.
  private startGeneration = 0;

  constructor(
    private readonly sources: () => EpgSource[],
    private readonly onUpdate: () => void,
  ) {}

  /**
   * The guide covers the eligible channels, so a visibility edit and a
   * mapping edit both have to re-derive it. Narrowing the selection is served
   * from the cache; only a selection that grew refetches.
   */
  reloadForChannels(): void {
    if (this.channelReloadTimer !== null) clearTimeout(this.channelReloadTimer);
    this.channelReloadTimer = setTimeout(() => {
      this.channelReloadTimer = null;
      const sources = this.sources();
      if (!sources.length) return;
      void EpgService.load(
        sources,
        PlaylistService.getEpgEligibleChannels(),
        () => this.onUpdate(),
      )
        .then(() => {
          this.onUpdate();
        })
        .catch(err => log.error('EPG reload after a channel change failed:', err));
    }, CONFIG.EPG.CHANNEL_CHANGE_RELOAD_DELAY);
  }

  stop(): void {
    this.startGeneration++;
    if (this.channelReloadTimer !== null) {
      clearTimeout(this.channelReloadTimer);
      this.channelReloadTimer = null;
    }
    this.intervalMs = undefined;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  schedule(force = false, delayOverride?: number): void {
    const intervalMs = StorageService.getEpgRefreshIntervalMs();
    const shouldRun = intervalMs !== null && this.sources().length > 0;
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
    const delayMs = delayOverride ?? EpgService.getNextRefreshDelayMs(intervalMs);
    this.timer = setTimeout(() => {
      this.timer = null;
      EpgService.refresh(() => this.onUpdate())
        .then((complete) => {
          this.onUpdate();
          this.scheduleAfter(complete);
        }, (err) => {
          log.error('EPG refresh failed:', err);
          this.scheduleAfter(false);
        });
    }, delayMs);
  }

  // Reading the cached guide blocks the main thread for seconds on a large
  // playlist, so the channel list paints first and the guide follows it.
  startAfterPaint(sources: EpgSource[], channels: Channel[], forceRefresh: boolean): void {
    const generation = this.startGeneration;
    // A render error must not skip the refreshes, or the guide stays stale.
    const start = (): void => {
      if (generation !== this.startGeneration) return;
      try {
        this.onUpdate();
      } catch (err) {
        log.error('Rendering the restored guide failed:', err);
      }
      this.start(forceRefresh);
    };
    void EpgService.restoreCached(sources, channels, afterNextPaint()).then(start);
  }

  private start(force: boolean): void {
    if (force) {
      EpgService.refresh(() => this.onUpdate(), true)
        .then((complete) => {
          this.onUpdate();
          this.scheduleAfter(complete);
        }, (err) => {
          log.error('EPG load failed:', err);
          this.scheduleAfter(false);
        });
    } else if (StorageService.getEpgRefreshIntervalMs() === null) {
      EpgService.refresh(() => this.onUpdate())
        .then(() => {
          this.onUpdate();
        }, err => log.error('Initial EPG load failed:', err));
    } else {
      this.schedule(true);
    }
  }

  // After a refresh ran, timed by when each source is next due, so a trimmed
  // guide is fetched again before it runs out.
  private scheduleAfter(complete: boolean): void {
    const intervalMs = StorageService.getEpgRefreshIntervalMs();
    this.schedule(
      true,
      intervalMs === null ? undefined : EpgService.getRefreshDelayAfterMs(intervalMs, complete),
    );
  }
}
