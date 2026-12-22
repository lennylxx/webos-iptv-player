import { expect, it } from 'vitest';
import { retainedMemory } from './retained-memory';

it('collects before the initial sample and after each reopen, gating growth from the first cycle', async () => {
  const events: string[] = [];
  const sizes = [10, 20, 23, 26];
  const measured = retainedMemory({
    async evaluate() { events.push('reopen'); return { nodes: 1 }; },
    async collect() { events.push('collect'); return {}; },
    async heap() {
      events.push('sample');
      return { usedSize: (sizes.shift() ?? 0) * 1048576, totalSize: 30000000, embedderHeapUsedSize: 0, backingStorageSize: 0 };
    },
  });
  await expect(measured).rejects.toThrow('View reopen retained 6 MiB');
  expect(events.join(' ')).toBe('collect sample' + ' reopen collect sample'.repeat(3));
});
