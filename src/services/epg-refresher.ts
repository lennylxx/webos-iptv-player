import { CONFIG } from '../config';
import type { Channel, EpgSource } from '../types';
import { afterNextPaint } from '../utils/dom';
import { createLogger } from '../utils/logger';
import { EpgService, type PlaybackGate } from './epg-service';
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
    private readonly gate?: PlaybackGate,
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
        this.gate,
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
    const generation = this.startGeneration;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh(false)
        .then((complete) => {
          if (generation !== this.startGeneration) return;
          this.onUpdate();
          this.scheduleAfter(complete);
        }, (err) => {
          if (generation !== this.startGeneration) return;
          log.error('EPG refresh failed:', err);
          this.scheduleAfter(false);
        });
    }, delayMs);
  }

  // Reading the cached guide blocks the main thread for seconds on a large
  // playlist, so the channel list paints first and the guide follows it.
  startAfterPaint(sources: EpgSource[], channels: Channel[], forceRefresh: boolean): void {
    const generation = this.startGeneration;
    // A single small M3U guide supplies the OSD even if OK beats the first refresh.
    const small = channels.length < CONFIG.EPG.PLAYBACK_HOLD_CHANNELS;
    const immediate = small && sources.length === 1 && sources[0].kind !== 'xtream' && !sources[0].includesXtream;
    // A render error must not skip the refreshes, or the guide stays stale.
    const start = (): void => {
      if (generation !== this.startGeneration) return;
      try {
        this.onUpdate();
      } catch (err) {
        log.error('Rendering the restored guide failed:', err);
      }
      this.start(forceRefresh, immediate);
    };
    // Small cached guides can supply the startup OSD immediately.
    const gate = !forceRefresh && !small ? this.gate : undefined;
    void EpgService.restoreCached(sources, channels, afterNextPaint(), gate).then(start);
  }

  private refresh(force: boolean, immediate = false): Promise<boolean> {
    return EpgService.refresh(() => this.onUpdate(), force, force || immediate ? undefined : this.gate);
  }

  private start(force: boolean, immediate: boolean): void {
    const timed = StorageService.getEpgRefreshIntervalMs() !== null;
    if (!force && timed && !immediate) {
      this.schedule(true);
      return;
    }
    const generation = this.startGeneration;
    this.refresh(force, immediate).then(complete => {
      if (generation !== this.startGeneration) return;
      this.onUpdate();
      if (force || timed) this.scheduleAfter(complete);
    }, err => {
      if (generation !== this.startGeneration) return;
      log.error('Initial EPG load failed:', err);
      if (force || timed) this.scheduleAfter(false);
    });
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
