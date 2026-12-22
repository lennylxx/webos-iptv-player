import { INTERACTIVE_NETWORKS, type InteractiveServer } from '../fixtures/interactive.ts';
import type { trackWrites } from '../probes/cache-writes.ts';
import { readGrowthStorage } from '../probes/storage.ts';
import type { Evaluate } from '../driver/cdp.ts';
import { checkedSearch, waitForProbe } from './interactive.ts';
import { runProfileCases, type GrowthCase, type ProfileNetwork, type StartCache } from './memory-growth.ts';

const phaseHours = { cold: 0, warm: 0, unchanged: 7, renewed: 7, changed: 14 };
export type WritePhase = keyof typeof phaseHours;
export const writePhases = Object.keys(phaseHours) as WritePhase[];

type Counts = ReturnType<ReturnType<typeof trackWrites>['report']>;

export async function measureWritePhase(server: InteractiveServer, io: {
  evaluate: Evaluate;
  timeoutMs?: number;
  sample?(): Promise<void>;
  quiet(ms: number): boolean | Promise<boolean>;
  report(workers: number): Counts | Promise<Counts>;
  observedWorkers?(): number;
}) {
  const raw = await waitForProbe(io.evaluate, io);
  checkedSearch(raw, server.fixture);
  // A remote probe snapshots counts in the page. The local observer drains
  // console messages through the storage read before checking worker counts.
  if (io.observedWorkers) {
    const storage = await io.evaluate(readGrowthStorage);
    return { ...await io.report(io.observedWorkers()), storage };
  }
  const counts = await io.report(raw.events['worker.lifecycle.created'].count);
  return { ...counts, storage: await io.evaluate(readGrowthStorage) };
}

type Measure = (phase: WritePhase, hours: number) => ReturnType<typeof measureWritePhase>;
export async function runCacheWrites(points: GrowthCase[], io: {
  network?: ProfileNetwork;
  withCase(server: InteractiveServer, index: number,
    run: (measure: Measure, startCache?: StartCache) => Promise<void>): Promise<void>;
  checkpoint?(results: unknown[]): Promise<void>;
}) {
  const results: unknown[] = [];
  await runProfileCases(points, io.network ?? {}, (server, point, index) =>
    io.withCase(server, index, (measure, startCache) => runWritePhases(server, measure, async row => {
      results.push({
        ...(startCache ? point : { label: point.label }), ...row,
        ...(startCache && row.phase === 'cold' && { startCache }),
      });
      await io.checkpoint?.(results);
    })));
  return results;
}

export async function runWritePhases<T extends Counts>(
  server: InteractiveServer,
  measure: (phase: WritePhase, hours: number) => Promise<T>,
  record: (sample: T & { phase: WritePhase; requests: Record<string, number> }) => Promise<void> | void,
) {
  for (const phase of writePhases) {
    if (phase === 'changed') server.changeGuideTitle();
    server.setNetwork(INTERACTIVE_NETWORKS.unthrottled);
    const sample = await measure(phase, phaseHours[phase]);
    const requests = server.stats.byRoute;
    if ((phase === 'cold' || phase === 'unchanged' || phase === 'changed')
      && (!requests['/xmltv.php'] || !requests['/get.php'])) {
      throw new Error(`Missing playlist or guide request: ${phase}`);
    }
    console.log(`Writes ${server.fixture.liveEntries}/${phase}: ${sample.cacheTx} cache transactions, `
      + `${sample.userTx} user transactions, ${sample.writeRequests} cache requests, `
      + `${sample.logicalWriteBytes} logical bytes`);
    await record({ ...sample, phase, requests });
  }
}
