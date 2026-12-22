import { assertRetainedMemory, runViewReopenCycle, summarizeRetainedMemory } from './navigation.ts';
import type { BrowserDriver } from '../driver/cdp.ts';

interface ReopenDriver extends Pick<BrowserDriver, 'collect' | 'heap'> {
  evaluate(fn: typeof runViewReopenCycle): ReturnType<typeof runViewReopenCycle>;
}

export async function retainedMemory(driver: ReopenDriver) {
  const sample = async () => {
    await driver.collect();
    return (await driver.heap()).usedSize;
  };
  const before = await sample();
  const cycles = [];
  for (let i = 0; i < 3; i++) {
    await driver.evaluate(runViewReopenCycle);
    cycles.push(await sample());
  }
  const report = summarizeRetainedMemory(before, cycles);
  assertRetainedMemory(report);
  return report;
}
