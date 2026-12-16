export type AfterLeaveScenario = 'phone' | 'catalogs' | 'search' | 'guide';

export const AFTER_LEAVE_SCENARIOS: AfterLeaveScenario[];

export interface AfterLeaveGuide {
  channels: number;
  programmes: number;
  offsetMinutes: number;
}

export const AFTER_LEAVE_GUIDE: AfterLeaveGuide;

export function afterLeaveScenarios(value?: string): AfterLeaveScenario[];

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

export function summarizeAfterLeave(samples: {
  before: AfterLeaveSample;
  held: AfterLeaveSample;
  after: AfterLeaveSample;
}): AfterLeaveSummary;

export function installPhoneRemoteProbe(): void;
export function setPhoneRemoteProbe(on: boolean): void;
export function readServicePort(): Promise<number | null>;
export function servicePortOrder(held: number | null, usual?: number[]): number[];
export function staleSearchCatalogRecords(options: { accountId: string }): Promise<void>;
export interface AfterLeaveGuideSettings {
  offsets: string | null;
  layout: string | null;
}
export function installAfterLeaveGuideFixture(
  options: AfterLeaveGuide & { epgUrl: string; playlistKey: string },
): Promise<AfterLeaveGuideSettings>;
export function restoreAfterLeaveGuideFixture(saved: AfterLeaveGuideSettings): void;
export function afterLeaveStep(options: {
  scenario: AfterLeaveScenario;
  step: 'ready' | 'work' | 'leave';
  channels?: number;
  servicePorts?: number[];
}): Promise<Record<string, number> | undefined>;

export interface AfterLeaveOptions {
  accountId: string;
  epgUrl: string;
  scenarios?: AfterLeaveScenario[];
  guide?: Partial<AfterLeaveGuide>;
  // false where a real bundled service relays the phone's commands (a TV):
  // the phone scenario then posts them to it instead of a preloaded stand-in.
  phoneProbe?: boolean;
  // The ports the service usually listens on, tried after the one its
  // heartbeat reports.
  servicePorts?: number[];
}

export interface AfterLeaveIo {
  // `timeoutMs`, when given, bounds how long the page may take to answer.
  evaluate: <Arg, Result>(
    fn: (arg: Arg) => Result | Promise<Result>,
    arg?: Arg,
    timeoutMs?: number,
  ) => Promise<Result>;
  delay: (milliseconds: number) => Promise<void>;
  // Resolves to the script's remover.
  addPreloadScript: (source: string) => Promise<() => Promise<unknown>>;
  reload: () => Promise<unknown>;
  collectGarbage: () => Promise<unknown>;
  pageHeapBytes: () => Promise<number>;
  workers: {
    count(): number;
    sampleHeap(options?: { collect?: boolean }): Promise<number>;
  };
  log?: (message: string) => void;
}

export type AfterLeaveReport = { durationMs: number } & Partial<Record<
  AfterLeaveScenario,
  AfterLeaveSummary & Record<string, number>
>>;

export function runAfterLeaveBenchmark(
  options: AfterLeaveOptions,
  io: AfterLeaveIo,
): Promise<AfterLeaveReport>;
