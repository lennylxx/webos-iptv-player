import type { CDPSession } from '@playwright/test';

export interface CpuProfile {
  nodes: Array<{
    id: number;
    callFrame: { functionName: string; scriptId: string; url: string; lineNumber: number; columnNumber: number };
    hitCount?: number;
    children?: number[];
  }>;
  startTime: number;
  endTime: number;
  samples: number[];
  timeDeltas: number[];
}

export interface WorkerObserver {
  count(): number;
  sampleHeap(options?: { collect?: boolean }): Promise<number>;
  sampleMemory(options?: { collect?: boolean }): Promise<{ usedSize: number; backingStorageSize: number | null }>;
  stop(): Promise<Array<{ url: string; chunks: CpuProfile[]; cpuMs: number; pausedMs: number }>>;
}

export interface WorkerCdp {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  on(method: string, listener: (params: any) => void): unknown;
  off(method: string, listener: (params: any) => void): unknown;
}

export function observeWorkers(
  cdp: CDPSession | WorkerCdp,
  options: { cpuRate: number; profile?: boolean },
): Promise<WorkerObserver>;

export function chunkCpu(
  profile: CpuProfile,
  pauses: Array<[number, number]>,
): { cpuMs: number; pausedMs: number };

export function mergeProfiles(chunks: CpuProfile[]): CpuProfile | null;

export function workerBusySamples(
  chunks: CpuProfile[],
  navigationStartSeconds: number,
): Array<[number, number]>;

export interface WorkerTaskWork {
  count: number;
  spanMs: number;
  busyMs: number;
  beforeReadyMs: number;
  lastEndMs: number;
}

export function summarizeWorkerWork(input: {
  busy: Array<[number, number]>;
  tasks: Array<[string, number, number, number]>;
  longTasks: Array<[number, number]>;
  readyMs: number;
  endMs: number;
}): {
  beforeReadyMs: number;
  afterReadyMs: number;
  criticalMs: number;
  tasks: Record<string, WorkerTaskWork>;
};
