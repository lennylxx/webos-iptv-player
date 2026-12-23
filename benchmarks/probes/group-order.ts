import { ChannelCustomizationService } from '../../src/services/channel-customization';

export function measureGroupOrder() {
  // Use the real move and sort paths without reading or saving the viewer's customizations.
  const service: typeof ChannelCustomizationService = Object.create(ChannelCustomizationService, {
    record: { value: { groupOrder: [] } },
    persist: { value: () => {} },
  });
  const keys = Array.from({ length: 5000 }, (_, i) => 'Group ' + String(i));
  const reversed = keys.slice().reverse();
  const changed = reversed.slice(1).concat(reversed[0]);
  const cold: number[] = [];
  const warm: number[] = [];
  const moved: number[] = [];
  const measure = (expected: string[]) => {
    const start = performance.now();
    const sorted = service.sortGroupKeys(keys);
    const elapsed = performance.now() - start;
    if (sorted.length !== expected.length || sorted.some((key, i) => key !== expected[i])) {
      throw new Error('Incorrect custom group order');
    }
    return elapsed;
  };
  for (let round = 0; round < 16; round++) {
    service.moveGroup(changed, reversed[0], reversed[1], false);
    const first = measure(reversed);
    const repeat = measure(reversed);
    service.moveGroup(reversed, reversed[0], reversed[reversed.length - 1], true);
    const rebuilt = measure(changed);
    if (round) {
      cold.push(first);
      warm.push(repeat);
      moved.push(rebuilt);
    }
  }
  const median = (samples: number[]) => {
    const ms = samples.slice().sort((a, b) => a - b)[Math.floor(samples.length / 2)];
    if (!Number.isFinite(ms) || ms <= 0) throw new Error('Missing custom group timing');
    return Math.round(ms * 100) / 100;
  };
  return {
    customOrderColdMs: median(cold), customOrderWarmMs: median(warm), customOrderChangedMs: median(moved),
    customOrderSamples: { cold, warm, moved },
  };
}
