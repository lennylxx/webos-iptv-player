export interface FrameSliceOptions {
  budgetMs?: number;
  shouldContinue?: () => boolean;
  // A slice waits at most this long for a frame: a page the TV draws no
  // frames for, as behind a playing video, still gets its work done.
  maxWaitMs?: number;
}

const DEFAULT_FRAME_BUDGET_MS = 6;

/** Runs `run` on the next frame, or after `maxWaitMs` when no frame comes first. */
export function onFrameOrTimeout(run: () => void, maxWaitMs: number): void {
  let ran = false;
  const once = (): void => {
    if (ran) return;
    ran = true;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    run();
  };
  const frame = requestAnimationFrame(once);
  const timer = setTimeout(once, maxWaitMs);
}

/**
 * Run synchronous work in bounded animation-frame slices. `step` returns true
 * when the work is complete; false means another unit remains.
 */
export function runInFrameSlices(
  step: () => boolean,
  options: FrameSliceOptions = {},
): Promise<boolean> {
  const budgetMs = options.budgetMs ?? DEFAULT_FRAME_BUDGET_MS;
  const shouldContinue = options.shouldContinue ?? (() => true);
  const maxWaitMs = options.maxWaitMs;
  const schedule = (run: () => void): void => {
    if (maxWaitMs === undefined) requestAnimationFrame(run);
    else onFrameOrTimeout(run, maxWaitMs);
  };

  return new Promise((resolve) => {
    const run = (): void => {
      if (!shouldContinue()) {
        resolve(false);
        return;
      }

      const startedAt = performance.now();
      do {
        if (step()) {
          resolve(true);
          return;
        }
        if (!shouldContinue()) {
          resolve(false);
          return;
        }
      } while (performance.now() - startedAt < budgetMs);

      schedule(run);
    };

    schedule(run);
  });
}
