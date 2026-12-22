import { assertPointerBenchmark, inspectPointerBenchmark, preparePointerBenchmark } from './startup.ts';
import type { BrowserDriver } from '../driver/cdp.ts';

export async function pointer(driver: Pick<BrowserDriver, 'evaluate' | 'click'>, scale: number) {
  const { x, y } = await driver.evaluate(preparePointerBenchmark);
  await driver.click(x, y);
  const report = await driver.evaluate(inspectPointerBenchmark);
  assertPointerBenchmark(report, scale);
  return report;
}
