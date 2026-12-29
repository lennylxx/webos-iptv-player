import { expect, it } from 'vitest';
import { qualityTierLabel } from './video-quality-labels';

it('names a widescreen size like the player bar does', () => {
  const label = (width: number, height: number): string =>
    qualityTierLabel({ width, height, bandwidth: 21000000, averageBandwidth: 0 });
  expect(label(3832, 1600)).toContain('4K');
  expect(label(2560, 1068)).toContain('1440p');
  expect(label(1920, 802)).toContain('1080p');
});
