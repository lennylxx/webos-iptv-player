import { once } from 'node:events';
import { spawn } from 'node:child_process';
import path from 'node:path';

export function rendererPidCommand(appId: string) {
  if (!/^[a-zA-Z0-9._-]+$/.test(appId)) throw new Error('Invalid TV app ID');
  // The app's utility process can outlive its renderer across a reinstall.
  return `pid=$(ps -ef | awk -v app="--app-id=${appId}" '
    {
      renderer = target = 0
      for (i = 1; i <= NF; i++) {
        if ($i == "--type=renderer") renderer = 1
        if ($i == app) target = 1
      }
      if (renderer && target) { pid = $2; count++ }
    }
    END { if (count == 1) print pid }
  '); `;
}

export async function startTvRendererRssSampler(appId: string, intervalMs: number = 10) {
  const command = rendererPidCommand(appId)
    + '[ -n "$pid" ] || exit 1; '
    + 'while [ -r "/proc/$pid/status" ]; do '
    + `awk '/^VmRSS:/{rss=$2}/^VmHWM:/{hwm=$2}END{print rss " " hwm}' `
    + '"/proc/$pid/status"; '
    + `usleep ${String(intervalMs * 1000)}; done`;
  const child = spawn(
    path.join(process.cwd(), 'scripts', 'tv.sh'),
    ['run', command],
    { detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const pid = child.pid;
  if (pid === undefined) throw new Error('TV RSS sampler did not start');
  let output = '';
  let errorOutput = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    errorOutput += chunk;
  });
  const started = Date.now();
  while (!/\d+\s+\d+/.test(output)) {
    if (child.exitCode !== null) {
      throw new Error(
        `TV RSS sampler exited before its first sample: ${errorOutput.trim()}`,
      );
    }
    if (Date.now() - started > 10_000) {
      process.kill(-pid, 'SIGTERM');
      throw new Error('Timed out waiting for the first TV RSS sample');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  let stopped = false;
  return async () => {
    if (stopped) return null;
    stopped = true;
    process.kill(-pid, 'SIGTERM');
    await Promise.race([
      once(child, 'close'),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    const samples = output.split('\n')
      .map((line) => line.trim().match(/^(\d+)\s+(\d+)$/))
      .filter(match => match !== null)
      .map((match) => ({
        rssKiB: Number(match[1]),
        highWaterKiB: Number(match[2]),
      }));
    if (samples.length === 0) {
      throw new Error(`TV RSS sampler produced no samples: ${errorOutput.trim()}`);
    }
    const mib = (kib: number) => Math.round(kib / 1024 * 100) / 100;
    const startRssKiB = samples[0].rssKiB;
    const peakRssKiB = Math.max(...samples.map((sample) => sample.rssKiB));
    const averageRssKiB = samples.reduce(
      (sum, sample) => sum + sample.rssKiB,
      0,
    ) / samples.length;
    return {
      rssSamples: samples.length,
      startRssMiB: mib(startRssKiB),
      peakRssMiB: mib(peakRssKiB),
      averageRssMiB: mib(averageRssKiB),
      peakRssDeltaMiB: mib(peakRssKiB - startRssKiB),
      rendererHighWaterMiB: mib(Math.max(
        ...samples.map((sample) => sample.highWaterKiB),
      )),
    };
  };
}
