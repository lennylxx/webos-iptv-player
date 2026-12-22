import { prepareParser } from '../probes/footprint.ts';
import type { Send } from './cdp.ts';
import { bytesToMiB } from '../shared/helpers.ts';
import { chromiumRendererRss } from './large-playlist.ts';
import type { CDPSession } from '@playwright/test';

export async function rendererRssMiB(cdp: CDPSession) {
  try {
    const { rssBytes } = await chromiumRendererRss(cdp);
    return rssBytes > 0 && Number.isFinite(rssBytes) ? bytesToMiB(rssBytes) : null;
  } catch {
    return null;
  }
}

// Poll independently of the page: a blocked main thread must not hide a renderer peak.
export function startGrowthRss(read: () => Promise<number | null>) {
  let peakRssMiB: number | null = null;
  let samples = 0;
  let missing = 0;
  let pending: Promise<void> | undefined;
  const sample = () => {
    if (pending) return;
    pending = read().then(value => {
      samples++;
      if (value === null) missing++;
      else peakRssMiB = Math.max(peakRssMiB ?? 0, value);
      pending = undefined;
    });
  };
  const timer = setInterval(sample, 100);
  sample();
  return {
    async stop() {
      clearInterval(timer);
      await pending;
    },
    async retained() {
      await this.stop();
      const retainedRssMiB = await read();
      if (peakRssMiB !== null && missing > Math.max(1, samples / 10)) {
        throw new Error(`Missing RSS for ${missing}/${samples} growth samples`);
      }
      return { peakRssMiB, retainedRssMiB, rssSamples: samples - missing };
    },
  };
}

const sampling = {
  samplingInterval: 32768, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true,
};

// Older debuggers silently ignore the collected-object flags. Check the
// behavior rather than accepting a live-object profile as allocation volume.
export async function checkAllocationSampling(send: Send) {
  await send('HeapProfiler.startSampling', sampling);
  let result;
  try {
    const probe = await send('Runtime.evaluate', {
      expression: '(function allocationProbe() { return new Array(262144).fill(1).length; })()',
    });
    if (probe.exceptionDetails) throw new Error('Allocation sampling probe failed');
    await send('HeapProfiler.collectGarbage');
  } finally {
    result = await send('HeapProfiler.stopSampling');
  }
  const seen = (node: typeof result.profile.head): boolean =>
    (node.callFrame.functionName === 'allocationProbe' && node.selfSize > 0) || !!node.children?.some(seen);
  if (!seen(result.profile.head)) throw new Error('Debugger cannot sample collected allocations');
}

interface AllocationNode {
  selfSize: number;
  children?: AllocationNode[];
}

function allocated(node: AllocationNode): number {
  return node.selfSize + (node.children ?? []).reduce((sum, child) => sum + allocated(child), 0);
}

// A peak heap sample can miss short-lived arrays entirely. Count allocations
// including objects already collected, separately from the timed app launch.
export async function parserAllocation(send: Send, kind: 'm3u' | 'xmltv', origin: string,
  profile: { liveEntries: number; programmeTotal: number }) {
  const args = { kind, origin, count: profile.liveEntries, programmes: profile.programmeTotal };
  const prepare = await send('Runtime.evaluate', {
    expression: `(${prepareParser})(${JSON.stringify(args)})`,
  });
  if (prepare.exceptionDetails || !prepare.result.objectId) throw new Error('Parser preparation failed');
  await send('HeapProfiler.collectGarbage');
  await send('HeapProfiler.startSampling', sampling);
  let allocation;
  try {
    const parsed = await send('Runtime.callFunctionOn', {
      objectId: prepare.result.objectId, functionDeclaration: 'function () { return this(); }', awaitPromise: true,
    });
    if (parsed.exceptionDetails) throw new Error(parsed.exceptionDetails.exception?.description ?? 'Parser sample failed');
  } finally {
    allocation = await send('HeapProfiler.stopSampling');
  }
  return bytesToMiB(allocated(allocation.profile.head));
}
