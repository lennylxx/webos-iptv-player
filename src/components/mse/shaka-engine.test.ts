import { describe, expect, it, vi } from 'vitest';
import { createShakaEngine, shakaQualityPlan, shakaQualityTiers, type ShakaPlayerLike } from './shaka-engine';
import { qualityRule, tierIndex, type QualityRule } from '../../utils/video-quality';

describe('Shaka quality restrictions', () => {
  const shakaRestrictions = (player: ShakaPlayerLike, rule: QualityRule) =>
    shakaQualityPlan(player, rule)?.restrictions;
  function ladder(secondHeight: number, secondRate: number): ShakaPlayerLike {
    const tracks = [[1920, 1080, 4000000], [2560, secondHeight, secondRate]].flatMap(
      ([width, height, rate], videoId) => [128000, 384000].map((audio, audioId) => ({
        width, height, videoId, audioId, bandwidth: rate + audio, active: !audioId && !videoId,
        audioCodec: null, channelsCount: 2, frameRate: 24, hdr: null, videoCodec: 'avc1',
      })),
    );
    return {
      getVariantTracks: () => tracks, getAudioTracks: () => [], getTextTracks: () => [],
      selectVariantTrack: vi.fn(), selectAudioTrack: vi.fn(), selectTextTrack: vi.fn(), destroy: vi.fn(),
    };
  }

  it('caps different video sizes even when menu bitrates are identical', () => {
    expect(shakaRestrictions(ladder(1068, 4000000), { kind: 'max', height: 1080 }))
      .toMatchObject({ maxWidth: 1920, maxHeight: 1080 });
  });

  it('keeps equal-rate pictures selectable and restores a pick by width', () => {
    const tiers = shakaQualityTiers(ladder(1080, 4000000));
    expect(tiers.map(tier => tier.width)).toEqual([1920, 2560]);
    expect(tierIndex({ kind: 'tier', width: 2560, height: 1080, bandwidth: 4128000 }, tiers)).toBe(1);
  });

  it('recognizes the old combined rate before falling back to a nearby video', () => {
    const player = ladder(1080, 4200000);
    const tracks = player.getVariantTracks();
    tracks.forEach(track => { track.width = 1920; });
    const rule = qualityRule('auto', { height: 1080, bandwidth: 4384000 });
    expect(tierIndex(rule, shakaQualityTiers(player))).toBe(0);
    expect(shakaRestrictions(player, rule)).toMatchObject({ minBandwidth: 4128000 });
  });

  it.each([
    { kind: 'tier', height: 1080, bandwidth: 4128000 } as const,
    { kind: 'lowest' } as const,
    { kind: 'max', height: 720 } as const,
  ])('excludes a wider video with overlapping audio combinations for %o', rule => {
    expect(shakaRestrictions(ladder(1080, 4200000), rule)).toMatchObject({
      minWidth: 1920, maxWidth: 1920, minHeight: 1080, maxHeight: 1080,
      minBandwidth: 4128000, maxBandwidth: 4384000,
    });
  });

  it('restores the saved video after the active audio bitrate changes', () => {
    expect(shakaRestrictions(ladder(1068, 4256000), { kind: 'tier', height: 1080, bandwidth: 4384000 }))
      .toMatchObject({ minHeight: 1080, maxHeight: 1080, minBandwidth: 4128000, maxBandwidth: 4384000 });
  });

  it('keeps a same-height pick when the other picture takes its old combined bitrate', () => {
    const player = ladder(1080, 4256000);
    const tracks = player.getVariantTracks();
    tracks[0].active = false;
    tracks[1].active = true;
    const selected = shakaQualityTiers(player)[0];
    expect(selected.bandwidth).toBe(4384000);
    const rule = qualityRule('auto', { height: selected.height, bandwidth: selected.pinBandwidth ?? selected.bandwidth });
    tracks[0].active = true;
    tracks[1].active = false;
    expect(tierIndex(rule, shakaQualityTiers(player))).toBe(0);
    expect(shakaRestrictions(player, rule)).toMatchObject({ minWidth: 1920, maxWidth: 1920 });
  });
});

describe('Shaka stream information', () => {
  it.each([
    ['ec-3', true, true],
    [' EC-3 ', true, true],
    ['ec-3', false, false],
    ['ec-3', undefined, false],
    ['ac-4', true, false],
    ['mp4a.40.2', true, false],
  ] as const)('maps codec %s and spatialAudio %s to Atmos %s', (audioCodec, spatialAudio, expected) => {
    const track = {
      active: true, audioCodec, spatialAudio, channelsCount: 6,
      videoCodec: 'dvh1.05.06', hdr: 'PQ', frameRate: 59.94,
    };
    const player: ShakaPlayerLike = {
      getAudioTracks: () => [],
      getTextTracks: () => [],
      getVariantTracks: () => [track],
      selectVariantTrack: vi.fn(),
      selectAudioTrack: vi.fn(),
      selectTextTrack: vi.fn(),
      destroy: vi.fn(),
    };
    const engine = createShakaEngine(player);
    expect(engine.streamInfo()).toEqual({
      videoCodec: 'dvh1.05.06', audioCodec, videoRange: 'PQ',
      frameRate: 59.94, audioChannels: '6', audioAtmos: expected,
    });
    track.active = false;
    expect(engine.streamInfo()).toBeNull();
  });
});
