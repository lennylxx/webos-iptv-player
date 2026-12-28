import { expect, it, vi } from 'vitest';
import { CONFIG } from '../config';
import { appWorkerGeneration, runAppWorkerTask, terminateAppWorker } from './app-worker-client';

it('retires the next idle worker after a constructor failure', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('document', { baseURI: 'http://host/' });
  let first = true;
  vi.stubGlobal('Worker', class {
    receive!: (event: unknown) => void;
    constructor() {
      if (first) {
        first = false;
        throw new Error('startup');
      }
    }
    addEventListener(type: string, listener: (event: unknown) => void) {
      if (type === 'message') this.receive = listener;
    }
    postMessage({ id }: { id: number }) {
      this.receive({ data: { id, kind: 'success', result: { persist: [] } } });
    }
    terminate() {}
  });
  try {
    const run = () => runAppWorkerTask('search.prewarm', { sources: [] });
    await expect(run()).rejects.toThrow('startup');
    await run();
    expect(appWorkerGeneration()).not.toBeNull();
    vi.advanceTimersByTime(CONFIG.WORKER_IDLE_TERMINATION_MS);
    expect(appWorkerGeneration()).toBeNull();
  } finally {
    terminateAppWorker();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
