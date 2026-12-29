import type { AudioOption, SubtitleOption } from '../../types';
import { hlsAudioOptions } from '../../utils/audio-tracks';
import { hlsSubtitleOptions } from '../../utils/subtitle-tracks';
import { nominalHeight } from '../../utils/resolution';
import { mseQualityTiers, tierIndex, tierRate, videoVariants, type QualityRule, type QualityTier } from '../../utils/video-quality';
import type { MseEngine, PipelineStreamInfo } from './engine';

type HlsInstance = InstanceType<typeof import('hls.js').default>;

type HlsLevel = HlsInstance['levels'][number];

// The declared rates: hls.js's averageBitrate drifts with the measured one
// when the master has no AVERAGE-BANDWIDTH.
function averageOf(level: HlsLevel): number {
  return Number(level.attrs?.['AVERAGE-BANDWIDTH']) || 0;
}

function rateOf(level: HlsLevel): number {
  return averageOf(level) || level.bitrate || level.maxBitrate;
}

export function hlsQualityTiers(hls: HlsInstance): QualityTier[] {
  const tiers = videoVariants((hls.levels || []).map(level => ({
    width: level.width,
    height: level.height,
    bandwidth: level.bitrate || level.maxBitrate,
    averageBandwidth: averageOf(level),
    videoCodec: level.videoCodec,
  })));
  for (const tier of tiers) tier.pinBandwidth = tierRate(tier);
  return mseQualityTiers(tiers);
}

// Before startLoad: hls.js keeps its levels sorted, height before bitrate.
export function applyHlsQuality(hls: HlsInstance, rule: QualityRule, tiers: QualityTier[]): void {
  const levels = hls.levels || [];
  if (!levels.length) return;
  if (rule.kind === 'max') {
    let last = -1;
    for (let i = levels.length - 1; i >= 0; i--) {
      const level = levels[i];
      if (nominalHeight(level.width, level.height) <= rule.height) {
        if (last < 0) last = i;
      } else if (last >= 0) {
        // A cropped higher tier below the cap index would still be picked by ABR.
        hls.removeLevel(i);
        last--;
      }
    }
    if (last >= 0) {
      if (last < hls.levels.length - 1) hls.autoLevelCapping = last;
      return;
    }
  }
  if (rule.kind === 'highest') {
    let top = 0;
    levels.forEach((level, index) => { if (rateOf(level) > rateOf(levels[top])) top = index; });
    hls.startLevel = top;
    return;
  }
  const tier = tiers[rule.kind === 'max' ? 0 : tierIndex(rule, tiers)];
  if (!tier) return;
  // A bitrate-sorted tier need not have the same index in hls.js.
  const index = levels.findIndex(level => rateOf(level) === tierRate(tier)
    && level.width === tier.width && level.height === tier.height && (level.bitrate || level.maxBitrate) === tier.bandwidth);
  if (index < 0) return;
  hls.startLevel = index;
  hls.loadLevel = index;
}

export function createHlsEngine(hls: HlsInstance, menuTiers?: () => QualityTier[] | null): MseEngine {
  return {
    audioOptions(): AudioOption[] {
      return hlsAudioOptions(hls.audioTracks || [], hls.audioTrack);
    },
    setAudioTrack(index: number): boolean {
      if (index < 0 || index >= (hls.audioTracks?.length || 0)) return false;
      hls.audioTrack = index;
      return true;
    },
    subtitleOptions(): SubtitleOption[] {
      return hlsSubtitleOptions(hls.subtitleTracks || [], hls.subtitleTrack);
    },
    setSubtitleTrack(index: number): boolean {
      hls.subtitleDisplay = index >= 0;
      if (index < (hls.subtitleTracks?.length || 0)) hls.subtitleTrack = index;
      return true;
    },
    streamInfo(): PipelineStreamInfo | null {
      const level = hls.loadLevelObj;
      return {
        videoCodec: level?.videoCodec ?? '',
        audioCodec: level?.audioCodec ?? '',
        videoRange: level?.videoRange ?? '',
        frameRate: level?.frameRate ?? 0,
        audioChannels: hls.audioTracks?.[hls.audioTrack]?.channels ?? '',
      };
    },
    qualityTiers(): QualityTier[] {
      return menuTiers?.() ?? hlsQualityTiers(hls);
    },
    destroy(): void {
      hls.destroy();
    },
  };
}
