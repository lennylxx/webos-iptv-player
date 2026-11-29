// Detects silent native stalls and shares a per-channel reconnect budget with
// explicit playback errors. DOM-free — the <video> element is injected via `probe`.

export interface StallProbe {
  currentTime: number;
  readyState: number; // HTMLMediaElement.readyState
  networkState: number; // HTMLMediaElement.networkState
  paused: boolean;
  seeking: boolean;
}

export interface StallRecovery {
  probe: StallProbe;
  frozenMs: number;
  reloadCount: number;
  maxReloads: number;
  cause: 'stall' | 'error';
}

export interface StallWatchdogOptions {
  probe: () => StallProbe;
  onReload: (recovery: StallRecovery) => void;
  onEscalate: (recovery: StallRecovery) => void;
  // True when another owner (a start deadline) handles this stall; the
  // reload budget is left untouched.
  holdStall?: (recovery: StallRecovery) => boolean;
  // False when a reload cannot help: the recovery escalates at once.
  canReload?: () => boolean;
  pollMs: number;
  freezeTicks: number;
  maxReloads: number;
  // Sustained forward playback required before refilling the reload budget.
  stableMs?: number;
}

// = HTMLMediaElement.HAVE_FUTURE_DATA (3), inlined because this module is DOM-free
// and unit-tested in the node env where HTMLMediaElement is undefined. readyState
// below it == not enough buffered to play the next frame forward.
const HAVE_FUTURE_DATA = 3;

export class StallWatchdog {
  private readonly probe: () => StallProbe;
  private readonly onReload: (recovery: StallRecovery) => void;
  private readonly onEscalate: (recovery: StallRecovery) => void;
  private readonly holdStall: (recovery: StallRecovery) => boolean;
  private readonly canReload: () => boolean;
  private readonly pollMs: number;
  private readonly freezeTicks: number;
  private readonly stableMs: number;
  private maxReloads: number;

  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTime = -1;
  private frozenTicks = 0;
  private reloadCount = 0;
  private progressStartedAt: number | null = null;
  private lastProgressAt: number | null = null;

  constructor(opts: StallWatchdogOptions) {
    this.probe = opts.probe;
    this.onReload = opts.onReload;
    this.onEscalate = opts.onEscalate;
    this.holdStall = opts.holdStall ?? (() => false);
    this.canReload = opts.canReload ?? (() => true);
    this.pollMs = opts.pollMs;
    this.freezeTicks = opts.freezeTicks;
    this.stableMs = opts.stableMs ?? 0;
    this.maxReloads = opts.maxReloads;
  }

  start(monitor = true, maxReloads = this.maxReloads): void {
    this.stop();
    this.lastTime = -1;
    this.frozenTicks = 0;
    this.reloadCount = 0;
    this.progressStartedAt = null;
    this.lastProgressAt = null;
    this.maxReloads = maxReloads;
    if (monitor) this.timer = setInterval(() => this.tick(), this.pollMs);
  }

  pause(): void {
    this.stop();
    const currentTime = this.probe().currentTime;
    this.lastTime = Number.isFinite(currentTime) ? currentTime : 0;
  }

  resume(): void {
    this.pause();
    this.timer = setInterval(() => this.tick(), this.pollMs);
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.frozenTicks = 0;
    this.progressStartedAt = null;
    this.lastProgressAt = null;
  }

  // A new source on the element gets a whole freeze window of its own.
  restartFreeze(): void {
    this.frozenTicks = 0;
  }

  currentReloadCount(): number {
    return this.reloadCount;
  }

  hasReloadBudget(): boolean {
    return this.reloadCount < this.maxReloads && this.canReload();
  }

  observeProgress(currentTime: number): boolean {
    if (!Number.isFinite(currentTime)) return false;
    if (currentTime > this.lastTime) {
      this.lastTime = currentTime;
      this.frozenTicks = 0;
      if (this.reloadCount > 0) {
        if (this.stableMs <= 0) {
          this.reloadCount = 0;
          this.progressStartedAt = null;
          this.lastProgressAt = null;
        } else {
          const now = Date.now();
          const maxGap = Math.max(this.pollMs * 2, 1);
          if (this.progressStartedAt === null
              || (this.lastProgressAt !== null && now - this.lastProgressAt > maxGap)) {
            this.progressStartedAt = now;
          } else if (now - this.progressStartedAt >= this.stableMs) {
            this.reloadCount = 0;
            this.progressStartedAt = null;
            this.lastProgressAt = null;
            return true;
          }
          this.lastProgressAt = now;
        }
      }
      return true;
    }
    this.lastTime = currentTime;
    return false;
  }

  recoverFromError(): boolean {
    this.stop();
    return this.recover(this.probe(), 0, 'error');
  }

  private recover(
    probe: StallProbe,
    frozenMs: number,
    cause: StallRecovery['cause'],
  ): boolean {
    this.progressStartedAt = null;
    this.lastProgressAt = null;
    const recovery: StallRecovery = {
      probe, frozenMs, cause,
      reloadCount: this.reloadCount,
      maxReloads: this.maxReloads,
    };
    if (this.reloadCount < this.maxReloads && this.canReload()) {
      recovery.reloadCount = ++this.reloadCount;
      this.onReload(recovery);
      // Re-baseline from the element after onReload (0 if swapped, unchanged if not).
      const currentTime = this.probe().currentTime;
      this.lastTime = Number.isFinite(currentTime) ? currentTime : 0;
      return true;
    }
    // onEscalate may synchronously start the next channel's watchdog.
    this.stop();
    this.onEscalate(recovery);
    return false;
  }

  private tick(): void {
    const p = this.probe();

    // A paused or scrubbing stream isn't a stall, nor continuous playback.
    if (p.paused || p.seeking) {
      this.lastTime = Number.isFinite(p.currentTime) ? p.currentTime : 0;
      this.frozenTicks = 0;
      this.progressStartedAt = null;
      this.lastProgressAt = null;
      return;
    }

    // Strictly forward progress == healthy. Refill the reload budget.
    if (p.currentTime > this.lastTime) {
      this.observeProgress(p.currentTime);
      return;
    }

    // Not advancing (frozen, or reset to ~0 by an in-place reload). Re-baseline
    // so a post-reload reset isn't misread as progress next tick.
    this.lastTime = p.currentTime;

    // Frozen but fully buffered is a momentary hiccup, not a stall; don't wipe
    // the stability window when a tick lands between two timeupdate events.
    if (p.readyState >= HAVE_FUTURE_DATA) {
      this.frozenTicks = 0;
      return;
    }

    this.progressStartedAt = null;
    this.lastProgressAt = null;
    this.frozenTicks++;
    if (this.frozenTicks < this.freezeTicks) return;

    this.frozenTicks = 0;
    const frozenMs = this.freezeTicks * this.pollMs;
    if (this.holdStall({
      probe: p, frozenMs, cause: 'stall', reloadCount: this.reloadCount, maxReloads: this.maxReloads,
    })) return;
    this.recover(p, frozenMs, 'stall');
  }
}
