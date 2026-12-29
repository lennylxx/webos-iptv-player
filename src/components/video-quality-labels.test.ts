import { expect, it } from 'vitest';
import { qualityTierLabel } from './video-quality-labels';

it.each([
  [3832, 1600, 21000000, '4K · 21 Mbps'],
  [640, 360, 1500000, '360p · 1.5 Mbps'],
  [0, 0, 1500000, '1.5 Mbps'],
])('formats the %ix%i menu option at %i bps', (width, height, bandwidth, expected) => {
  expect(qualityTierLabel({ width, height, bandwidth, averageBandwidth: 0 })).toBe(expected);
});
