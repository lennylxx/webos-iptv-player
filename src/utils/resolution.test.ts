import { describe, expect, it } from 'vitest';
import { nominalHeight, resolutionBadge, resolutionName } from './resolution';

describe('nominalHeight', () => {
  it.each([
    [2048, 858, 1080], [4096, 1716, 2160],
    [2200, 920, 920], [1600, 675, 675],
  ])('recognizes cinema scope but does not invent a height for %ix%i', (width, height, expected) => {
    expect(nominalHeight(width, height)).toBe(expected);
  });

  it.each([
    [256, 144], [320, 180], [416, 234], [426, 240], [640, 360],
    [768, 432], [854, 480], [960, 540], [1024, 576], [1280, 720],
    [1536, 864], [1600, 900], [1664, 936], [1920, 1080],
    [2560, 1440], [3840, 2160], [7680, 4320],
  ])('preserves the streaming rendition height for %ix%i', (width, height) => {
    expect(nominalHeight(width, height)).toBe(height);
  });

  it.each([
    [176, 144], [320, 240], [352, 240], [352, 288], [480, 360],
    [352, 480], [480, 480], [544, 480], [640, 480], [704, 480], [720, 480],
    [352, 576], [480, 576], [544, 576], [704, 576], [720, 576], [768, 576],
    [960, 720], [1280, 1080], [1440, 1080],
  ])('keeps the line count for a narrow or anamorphic %ix%i frame', (width, height) => {
    expect(nominalHeight(width, height)).toBe(height);
  });

  it.each([
    [854, 356, 480], [960, 400, 540],
    [1280, 532, 720], [1280, 534, 720], [1280, 536, 720], [1280, 544, 720],
    [1280, 640, 720], [1280, 692, 720],
    [1920, 800, 1080], [1920, 802, 1080], [1920, 804, 1080], [1920, 816, 1080],
    [1920, 960, 1080], [1920, 1038, 1080], [1920, 1040, 1080],
    [2560, 1068, 1440], [2560, 1072, 1440], [2560, 1080, 1440],
    [3832, 1600, 2160], [3840, 1600, 2160], [3840, 1608, 2160],
    [3840, 1632, 2160], [3840, 1920, 2160], [3840, 2076, 2160],
    [7680, 3200, 4320], [7680, 3216, 4320],
  ])('matches a cropped %ix%i film to its %ip source', (width, height, expected) => {
    expect(nominalHeight(width, height)).toBe(expected);
  });

  it.each([
    [1998, 1080], [2048, 1080], [3440, 1440],
    [3996, 2160], [4096, 2160], [5120, 2160],
  ])('keeps the standard height of a wider %ix%i frame', (width, height) => {
    expect(nominalHeight(width, height)).toBe(height);
  });

  it.each([
    [1920, 1088, 1080], [1916, 1076, 1080], [1416, 1072, 1080],
    [0, 720, 720], [1920, 0, 0], [0, 0, 0],
  ])('handles padding, trimming or missing dimensions for %ix%i', (width, height, expected) => {
    expect(nominalHeight(width, height)).toBe(expected);
  });
});

describe('resolutionBadge', () => {
  it.each([[7680, 3216], [2048, 858], [1664, 936], [2200, 920]])(
    'uses the menu resolution name for %ix%i above SD', (width, height) => {
      const heightForLabel = nominalHeight(width, height);
      expect(resolutionBadge(width, height)?.label).toBe(resolutionName(heightForLabel));
    },
  );

  it.each([
    [640, 360, 'SD'], [720, 576, 'SD'], [1280, 534, '720p'],
    [1920, 804, '1080p'], [2048, 858, '1080p'], [2560, 1068, '1440p'],
    [3440, 1440, '1440p'], [3832, 1600, '4K'], [4096, 1716, '4K'],
  ])('shows %ix%i as %s on the player bar', (width, height, label) => {
    expect(resolutionBadge(width, height)?.label).toBe(label);
  });

  it('tiers by height', () => {
    expect(resolutionBadge(3840, 2160)).toEqual({ label: '4K', tier: 'uhd' });
    expect(resolutionBadge(1920, 1080)).toEqual({ label: '1080p', tier: 'fhd' });
    expect(resolutionBadge(1920, 1088)).toEqual({ label: '1080p', tier: 'fhd' });
    expect(resolutionBadge(1280, 720)).toEqual({ label: '720p', tier: 'hd' });
    expect(resolutionBadge(720, 576)).toEqual({ label: 'SD', tier: 'sd' });
  });
  it('returns null for unknown height', () => {
    expect(resolutionBadge(0, 0)).toBeNull();
  });
});

describe('resolutionName', () => {
  it.each([
    [0, ''], [360, '360p'], [576, '576p'], [936, '936p'], [1440, '1440p'],
    [2160, '4K'], [4320, '8K'],
  ])('names a nominal height of %i as "%s"', (height, expected) => {
    expect(resolutionName(height)).toBe(expected);
  });
});
