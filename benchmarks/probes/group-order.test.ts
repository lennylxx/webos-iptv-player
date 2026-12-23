import { expect, it, vi } from 'vitest';
import { measureGroupOrder } from './group-order.ts';

vi.mock('../../src/services/storage-service', () => ({ StorageService: {} }));

it('measures fresh, reused and replaced orders without touching storage', () => {
  let time = 0;
  const durations = [90, 90, 90, ...Array.from({ length: 15 }, (_, i) => [i + 1, 2, 3]).flat()];
  let calls = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => {
    if (calls % 2) time += durations[Math.floor(calls / 2)];
    calls++;
    return time;
  });
  try {
    const sample = measureGroupOrder();
    expect(sample).toMatchObject({ customOrderColdMs: 8, customOrderWarmMs: 2, customOrderChangedMs: 3 });
    expect(sample.customOrderSamples.cold).toHaveLength(15);
  } finally {
    clock.mockRestore();
  }
});
