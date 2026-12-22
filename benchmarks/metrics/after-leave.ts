export interface AfterLeaveSample {
  pageBytes: number;
  workerBytes: number;
  workers: number;
}

export interface AfterLeaveSummary {
  pageBeforeMiB: number;
  pageHeldMiB: number;
  pageAfterMiB: number;
  pageRetainedMiB: number;
  workerBeforeMiB: number;
  workerHeldMiB: number;
  workerAfterMiB: number;
  workerRetainedMiB: number;
  workersBefore: number;
  workersHeld: number;
  workersAfter: number;
}

const MIB = 1_048_576;
const round = (value: number) => Math.round(value * 10) / 10;

// A scenario's samples: `before` on Live, `held` with the work still shown,
// and `after` back on Live. Each holds the page heap, the summed Worker
// heaps, and the live Worker count.
export function summarizeAfterLeave({ before, held, after }: {
  before: AfterLeaveSample;
  held: AfterLeaveSample;
  after: AfterLeaveSample;
}): AfterLeaveSummary {
  const mib = (bytes: number) => round(bytes / MIB);
  return {
    pageBeforeMiB: mib(before.pageBytes),
    pageHeldMiB: mib(held.pageBytes),
    pageAfterMiB: mib(after.pageBytes),
    pageRetainedMiB: mib(after.pageBytes - before.pageBytes),
    workerBeforeMiB: mib(before.workerBytes),
    workerHeldMiB: mib(held.workerBytes),
    workerAfterMiB: mib(after.workerBytes),
    workerRetainedMiB: mib(after.workerBytes - before.workerBytes),
    workersBefore: before.workers,
    workersHeld: held.workers,
    workersAfter: after.workers,
  };
}
