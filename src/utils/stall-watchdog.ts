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
  private unbufferedTicks = 0;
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
    this.restartFreeze();
    this.progressStartedAt = null;
    this.lastProgressAt = null;
  }

  // A new source or seek target gets a whole freeze window of its own.
  restartFreeze(): void {
    this.frozenTicks = 0;
    this.unbufferedTicks = 0;
  }

  // A seek can start and finish between polls without playing a frame.
  noteSeek(): void {
    this.restartFreeze();
    this.progressStartedAt = null;
    this.lastProgressAt = null;
    this.lastTime = this.probe().currentTime;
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
      this.restartFreeze();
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

    if (p.paused || (p.seeking && p.currentTime !== this.lastTime) || p.currentTime < this.lastTime) {
      this.lastTime = Number.isFinite(p.currentTime) ? p.currentTime : 0;
      this.restartFreeze();
      this.progressStartedAt = null;
      this.lastProgressAt = null;
      return;
    }

    // Strictly forward progress == healthy. Refill the reload budget.
    if (p.currentTime > this.lastTime) {
      this.observeProgress(p.currentTime);
      return;
    }

    // webOS can stay seeking or report full buffers indefinitely after a
    // missing segment. Bound both even if the reported state fluctuates.
    this.frozenTicks++;
    const unbuffered = !p.seeking && p.readyState < HAVE_FUTURE_DATA;
    this.unbufferedTicks = unbuffered ? this.unbufferedTicks + 1 : 0;
    if (p.seeking || unbuffered) {
      this.progressStartedAt = null;
      this.lastProgressAt = null;
    }
    if (this.unbufferedTicks < this.freezeTicks && this.frozenTicks < 2 * this.freezeTicks) return;

    const frozenMs = this.frozenTicks * this.pollMs;
    this.restartFreeze();
    if (this.holdStall({
      probe: p, frozenMs, cause: 'stall', reloadCount: this.reloadCount, maxReloads: this.maxReloads,
    })) return;
    this.recover(p, frozenMs, 'stall');
  }
}
