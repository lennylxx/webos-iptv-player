import { playbackMemory } from '../services/playback-memory';
import { CONFIG } from '../config';

// Each load owns a quiet startup interval. Buffering restarts it without
// ever delaying the stream or letting a previous load start an analysis.
export class PlaybackPriority {
  private deadline = 0;
  private stableAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private controller: AbortController | null = null;
  private probe: ((signal: AbortSignal) => Promise<void>) | null = null;

  start(): void {
    this.stop();
    playbackMemory.start();
    this.deadline = Date.now() + CONFIG.PLAYER.MAX_BACKGROUND_DELAY_MS;
  }

  analyze(probe: (signal: AbortSignal) => Promise<void>): void {
    this.probe = probe;
    this.schedule();
  }

  canProbe(): boolean {
    return this.stableAt !== 0;
  }

  playing(): void {
    if (!this.deadline || this.stableAt) return;
    playbackMemory.playing();
    this.stableAt = Date.now() + CONFIG.PLAYER.PROBE_DELAY_MS;
    this.schedule();
  }

  private schedule(): void {
    const probe = this.probe;
    if (!probe || !this.stableAt || this.timer !== null || this.controller) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const controller = new AbortController();
      this.controller = controller;
      const done = (): void => {
        if (this.controller !== controller) return;
        this.controller = null;
        this.probe = null;
      };
      void probe(controller.signal).then(done, done);
    }, Math.max(0, this.stableAt - Date.now()));
  }

  waiting(): void {
    if (!this.deadline) return;
    playbackMemory.waiting();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.controller?.abort();
    this.controller = null;
    if (this.stableAt) this.deadline = Date.now() + CONFIG.PLAYER.MAX_BACKGROUND_DELAY_MS;
    this.stableAt = 0;
  }

  backgroundDelay(): number {
    const until = this.stableAt
      ? Math.min(this.deadline, this.stableAt + CONFIG.PLAYER.BACKGROUND_GAP_MS) : this.deadline;
    return Math.max(0, until - Date.now());
  }

  async waitForBackground(signal: AbortSignal, urgent: () => boolean): Promise<void> {
    const deadline = Date.now() + CONFIG.PLAYER.MAX_BACKGROUND_DELAY_MS;
    while (!signal.aborted && !urgent()) {
      const delay = Math.min(deadline - Date.now(), this.backgroundDelay());
      if (delay <= 0) return;
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(250, delay)));
    }
  }

  stop(): void {
    this.waiting();
    this.probe = null;
    playbackMemory.finish();
    this.deadline = 0;
  }
}
