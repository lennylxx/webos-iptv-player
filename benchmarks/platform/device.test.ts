import { expect, it } from 'vitest';
import { selectDevice } from './device.ts';

it('uses the configured default but never substitutes it for a missing explicit device', () => {
  const devices = [
    { name: 'tv', deviceinfo: { ip: '192.0.2.1' } },
    { name: 'lab', deviceinfo: { ip: '192.0.2.2' }, default: true },
  ];
  expect(selectDevice(devices).name).toBe('lab');
  expect(selectDevice(devices, 'tv').name).toBe('tv');
  expect(() => selectDevice(devices, 'other')).toThrow('TV device configuration failed');
});
