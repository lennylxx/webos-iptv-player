import type { AudioOption, SubtitleOption } from '../../types';
import { nominalHeight } from '../../utils/resolution';
import { mseQualityTiers, tierIndex, tierRate, type QualityRule, type QualityTier } from '../../utils/video-quality';
import type { MseEngine, PipelineStreamInfo } from './engine';

interface ShakaAudioTrack {
  active: boolean;
  channelsCount: number | null;
  codecs: string | null;
  label: string | null;
  language: string;
  primary: boolean;
}

interface ShakaTextTrack {
  active: boolean;
  forced: boolean;
  label: string | null;
  language: string;
  primary: boolean;
}

interface ShakaVariantTrack {
  active: boolean;
  bandwidth?: number;
  width?: number | null;
  height?: number | null;
  videoId?: number | null;
  audioId?: number | null;
  audioCodec: string | null;
  channelsCount: number | null;
  frameRate: number | null;
  hdr: string | null;
  videoCodec: string | null;
  spatialAudio?: boolean;
}

export interface ShakaPlayerLike {
  getAudioTracks(): ShakaAudioTrack[];
  getTextTracks(): ShakaTextTrack[];
  getVariantTracks(): ShakaVariantTrack[];
  selectVariantTrack(track: ShakaVariantTrack, clearBuffer: boolean): void;
  selectAudioTrack(track: ShakaAudioTrack): void;
  selectTextTrack(track?: ShakaTextTrack | null): void;
  destroy(): void | Promise<void>;
}

interface ShakaVideo {
  videoId?: number | null;
  tier: QualityTier;
  /** Every audio pairing's combined bandwidth, which Shaka's restrictions compare. */
  bandwidths: number[];
}

// Shaka lists one variant per video and audio pairing; a tier is a video, shown
// at its bandwidth with the playing audio.
function shakaVideos(tracks: ShakaVariantTrack[], audioId = tracks.find(track => track.active)?.audioId): ShakaVideo[] {
  const videos = new Map<string, ShakaVideo>();
  for (const track of tracks) {
    const bandwidth = track.bandwidth || 0;
    const key = track.videoId !== null && track.videoId !== undefined
      ? `id:${track.videoId}` : `${track.width || 0}:${track.height || 0}:${track.videoCodec || ''}:${bandwidth}`;
    let video = videos.get(key);
    if (!video) {
      video = {
        videoId: track.videoId,
        tier: { width: track.width || 0, height: track.height || 0, bandwidth, averageBandwidth: 0 },
        bandwidths: [],
      };
      videos.set(key, video);
    }
    video.bandwidths.push(bandwidth);
    if (track.audioId === audioId) video.tier.bandwidth = bandwidth;
  }
  // Use the same audio pairing for saved picks regardless of the active language.
  videos.forEach(({ tier, bandwidths }) => {
    tier.pinBandwidth = Math.min(...bandwidths);
    tier.audioRates = bandwidths;
  });
  return Array.from(videos.values()).sort((a, b) => tierRate(a.tier) - tierRate(b.tier));
}

export function shakaQualityTiers(player: ShakaPlayerLike, fullMenu?: ShakaVariantTrack[]): QualityTier[] {
  const current = player.getVariantTracks();
  const videos = shakaVideos(fullMenu ?? current, current.find(track => track.active)?.audioId);
  return mseQualityTiers(videos.map(video => video.tier).filter(tier => tier.bandwidth > 0));
}

// Shaka normalizes portrait tracks to landscape before comparing restrictions.
function dimensions({ width, height }: QualityTier) {
  return width && height > width ? { width: height, height: width } : { width, height };
}

interface ShakaQualityPlan {
  restrictions: Record<string, number>;
  videoId?: number | null;
}

export function shakaQualityPlan(player: ShakaPlayerLike, rule: QualityRule): ShakaQualityPlan | null {
  const videos = shakaVideos(player.getVariantTracks());
  if (videos.length < 2) return null;
  if (rule.kind === 'max') {
    const allowed = videos.filter(({ tier }) => nominalHeight(tier.width, tier.height) <= rule.height);
    if (allowed.length === videos.length) return null;
    if (allowed.length) {
      // Shaka compares coded dimensions, not the label on the quality menu.
      const sizes = allowed.map(({ tier }) => dimensions(tier));
      const maxHeight = Math.max(...sizes.map(size => size.height));
      const maxWidth = Math.max(...sizes.map(size => size.width));
      const limits: Record<string, number> = { maxHeight };
      const excluded = videos.filter(({ tier }) => nominalHeight(tier.width, tier.height) > rule.height
        && dimensions(tier).height <= maxHeight);
      if (excluded.some(({ tier }) => dimensions(tier).width > maxWidth)) limits.maxWidth = maxWidth;
      const inside = excluded.filter(({ tier }) => dimensions(tier).width <= maxWidth);
      if (!inside.length) return { restrictions: limits };

      // Ultrawide and padded pictures can enclose a disallowed size. Keep all
      // audio pairings if bandwidth separates them; otherwise pin an allowed size.
      const low = Math.min(...allowed.map(video => Math.min(...video.bandwidths)));
      const high = Math.max(...allowed.map(video => Math.max(...video.bandwidths)));
      if (inside.some(video => video.bandwidths.some(rate => rate < low))) limits.minBandwidth = low;
      if (inside.some(video => video.bandwidths.some(rate => rate > high))) limits.maxBandwidth = high;
      const minHeight = Math.min(...sizes.map(size => size.height));
      const minWidth = Math.min(...sizes.map(size => size.width));
      for (const video of inside) {
        if (!video.bandwidths.some(rate => rate >= low && rate <= high)) continue;
        const size = dimensions(video.tier);
        if (size.height < minHeight) limits.minHeight = minHeight;
        else if (size.width < minWidth) limits.minWidth = minWidth;
        else return pinVideo(allowed[0]);
      }
      return { restrictions: limits };
    }
  }
  // Shaka fails playback if a cap excludes every variant.
  if (rule.kind !== 'max' && rule.kind !== 'lowest' && rule.kind !== 'tier') return null;
  // Match the actual video, not a menu rate shared by multiple pictures.
  const index = rule.kind === 'tier' ? tierIndex(rule, videos.map(video => video.tier)) : 0;
  return pinVideo(videos[index]);
}

function pinVideo(video: ShakaVideo): ShakaQualityPlan {
  const { width, height } = dimensions(video.tier);
  return {
    videoId: video.videoId,
    restrictions: {
      minBandwidth: Math.min(...video.bandwidths),
      maxBandwidth: Math.max(...video.bandwidths),
      ...(width ? { minWidth: width, maxWidth: width } : {}),
      ...(height ? { minHeight: height, maxHeight: height } : {}),
    },
  };
}

// Shaka may choose another video on an audio change even with ABR disabled.
export function restoreShakaVideo(player: ShakaPlayerLike, videoId: number): void {
  const tracks = player.getVariantTracks();
  const active = tracks.find(track => track.active);
  if (active?.videoId === videoId) return;
  const target = tracks.find(track => track.videoId === videoId && track.audioId === active?.audioId)
    ?? tracks.find(track => track.videoId === videoId);
  if (target) player.selectVariantTrack(target, true);
}

export function createShakaEngine(player: ShakaPlayerLike, menuTracks?: () => ShakaVariantTrack[] | undefined): MseEngine {
  return {
    audioOptions(): AudioOption[] {
      return player.getAudioTracks().map((track, index) => ({
        index,
        name: track.label || '',
        lang: track.language || '',
        isDefault: track.primary,
        active: track.active,
      }));
    },
    setAudioTrack(index: number): boolean {
      const tracks = player.getAudioTracks();
      if (index < 0 || index >= tracks.length) return false;
      if (!tracks[index].active) player.selectAudioTrack(tracks[index]);
      return true;
    },
    subtitleOptions(): SubtitleOption[] {
      return player.getTextTracks().map((track, index) => ({
        index,
        name: track.label || '',
        lang: track.language || '',
        isDefault: track.primary,
        isForced: track.forced,
        active: track.active,
      }));
    },
    setSubtitleTrack(index: number): boolean {
      const tracks = player.getTextTracks();
      if (index < 0) {
        if (tracks.some(track => track.active)) player.selectTextTrack();
        return true;
      }
      if (index >= tracks.length) return false;
      if (!tracks[index].active) player.selectTextTrack(tracks[index]);
      return true;
    },
    streamInfo(): PipelineStreamInfo | null {
      const active = player.getVariantTracks().find(track => track.active);
      if (!active) return null;
      return {
        videoCodec: active.videoCodec || '',
        audioCodec: active.audioCodec || '',
        videoRange: active.hdr || '',
        frameRate: active.frameRate || 0,
        audioChannels: active.channelsCount ? String(active.channelsCount) : '',
        audioAtmos: active.spatialAudio === true && active.audioCodec?.trim().toLowerCase().split('.')[0] === 'ec-3',
      };
    },
    qualityTiers(): QualityTier[] {
      return shakaQualityTiers(player, menuTracks?.());
    },
    destroy(): void | Promise<void> {
      return player.destroy();
    },
  };
}
