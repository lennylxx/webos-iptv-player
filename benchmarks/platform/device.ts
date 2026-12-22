import { execFileSync } from 'node:child_process';

type Device = { name: string; default?: boolean; deviceinfo?: { ip?: string; port?: number } };

export function selectDevice(devices: Device[], requested?: string) {
  const entry = requested ? devices.find(item => item.name === requested)
    : devices.find(item => item.default) ?? (devices.length === 1 ? devices[0] : undefined);
  if (!entry?.deviceinfo?.ip || !entry.name) throw new Error('TV device configuration failed: select a configured TV_DEVICE');
  return { name: entry.name, host: entry.deviceinfo.ip, port: entry.deviceinfo.port };
}

export function configuredDevice() {
  let devices: Device[];
  try {
    devices = JSON.parse(execFileSync('ares-setup-device', ['-F', '-j'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }));
  } catch {
    throw new Error('TV device configuration failed: cannot read configured devices');
  }
  const device = selectDevice(devices, process.env.TV_DEVICE);
  if (process.env.BENCHMARK_DEVICE && JSON.stringify(device) !== process.env.BENCHMARK_DEVICE) {
    throw new Error('Configured TV changed during benchmark');
  }
  return device;
}
