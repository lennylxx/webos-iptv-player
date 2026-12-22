import { arch, cpus, platform } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Browser } from '@playwright/test';
import { idleBeforeFloor, type DesktopHost } from '../metrics/desktop-host.ts';

export function cpuTimes() {
  const counters = cpus().map(c => c.times);
  return {
    idle: counters.reduce((sum, c) => sum + c.idle, 0),
    total: counters.reduce((sum, c) => sum + Object.values(c).reduce((a, b) => a + b, 0), 0),
  };
}

function idleSince(start: ReturnType<typeof cpuTimes>) {
  const end = cpuTimes();
  const fraction = (end.idle - start.idle) / (end.total - start.total);
  return Math.round(fraction * 1000) / 1000;
}

// Run identical work in a disposable renderer, never in the measured app.
function spin(warmup: number) {
  let checksum = 1;
  const times = [];
  for (let i = 0; i < warmup + 7; i++) {
    const start = performance.now();
    for (let j = 0; j < 5_000_000; j++) checksum = Math.imul(checksum ^ j, 16777619);
    if (i >= warmup) times.push(performance.now() - start);
  }
  return { checksum, ms: times.sort((a, b) => a - b)[3] };
}

export async function monitorHost(browser: Browser, rate: number): Promise<() => DesktopHost> {
  const page = await browser.newPage();
  let nativeMs, measuredMs, idleBefore;
  try {
    // Let the build and browser launch settle before judging the host.
    for (let attempt = 1; ; attempt++) {
      const initial = cpuTimes();
      await sleep(1000);
      idleBefore = idleSince(initial);
      if (idleBefore >= idleBeforeFloor || attempt === 5) break;
    }
    const session = await page.context().newCDPSession(page);
    await page.evaluate(spin, 8);
    const native = await page.evaluate(spin, 1);
    nativeMs = native.ms;
    measuredMs = nativeMs;
    if (rate !== 1) {
      await session.send('Emulation.setCPUThrottlingRate', { rate });
      const slowed = await page.evaluate(spin, 1);
      if (slowed.checksum !== native.checksum) throw Error('CPU calibration workload changed');
      measuredMs = slowed.ms;
    }
  } finally {
    await page.close();
  }
  const start = cpuTimes();
  const calibration = {
    policy: 'default' as const, platform: platform(), arch: arch(), rate, idleBefore,
    nativeMs: Number(nativeMs.toFixed(3)), measuredMs: Number(measuredMs.toFixed(3)),
  };
  console.log(`Desktop CPU: ${(measuredMs / nativeMs).toFixed(2)}x (requested ${rate}x), idle before ${Math.round(idleBefore * 100)}%`);
  return () => ({ ...calibration, idleDuring: idleSince(start) });
}
