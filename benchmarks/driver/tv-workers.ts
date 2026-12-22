import { bounded } from './app-teardown.ts';
import { observeWorkers, type WorkerCdp } from './worker-observer.ts';
import type { TvClient } from '../platform/tv-runner.ts';

export function observeTvWorkers(client: TvClient, profile = false) {
  const unsubscribers = new Map<unknown, () => void>();
  const cdp: WorkerCdp = {
    send: (method, params) => bounded(client.call(method, params), 60_000, `CDP ${method}`),
    on: (method, listener) => { unsubscribers.set(listener, client.on(method, listener)); },
    off: (_method, listener) => {
      unsubscribers.get(listener)?.();
      unsubscribers.delete(listener);
    },
  };
  return observeWorkers(cdp, { cpuRate: 1, profile });
}
