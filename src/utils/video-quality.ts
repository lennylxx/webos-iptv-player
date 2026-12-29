import type { StreamVariant } from './stream-info';
import { nominalHeight } from './resolution';

// The Video quality setting. webOS takes it as mediaOption
// option.adaptiveStreaming.bps (start/minimum/maximum). webOS 25 starts on the
// highest variant at or below `start`, webOS 4 on the first at or above it; both
// keep adaptive switching inside [minimum, maximum] for the whole session and
// drop the range when maximum < minimum. maxWidth/maxHeight only size the
// decoder, so a resolution cap is a bitrate cap.
export const VIDEO_QUALITIES = ['auto', 'highest', 'max2160', 'max1440', 'max1080', 'max720', 'lowest'] as const;
export type VideoQuality = typeof VIDEO_QUALITIES[number];

export function isVideoQuality(value: unknown): value is VideoQuality {
  return (VIDEO_QUALITIES as readonly unknown[]).indexOf(value) !== -1;
}

const CAP_HEIGHT: Partial<Record<VideoQuality, number>> = { max2160: 2160, max1440: 1440, max1080: 1080, max720: 720 };

// Above any IPTV variant, and inside the 32-bit int the TV parses.
const HIGHEST_START_BPS = 1000000000;

export interface QualityTier {
  width: number;
  height: number;
  bandwidth: number;
  averageBandwidth: number;
  /** Stable MSE pick independent of the active audio or measured bitrate. */
  pinBandwidth?: number;
  /** Older picks stored the combined rate of whichever audio was active. */
  audioRates?: readonly number[];
}

interface QualityPick {
  width?: number;
  height: number;
  bandwidth: number;
}

export type QualityRule =
  | { kind: 'auto' }
  | { kind: 'highest' }
  | { kind: 'lowest' }
  | { kind: 'max'; height: number }
  | ({ kind: 'tier' } & QualityPick);

export interface BpsOption {
  start?: number;
  minimum?: number;
  maximum?: number;
}

// A channel's own pick from the player menu; absent follows the setting.
export type QualityOverride = 'auto' | QualityPick;

export function qualityPick(tier: QualityTier): QualityPick {
  return {
    ...(tier.pinBandwidth && tier.width ? { width: tier.width } : {}),
    height: tier.height,
    bandwidth: tier.pinBandwidth ?? tier.bandwidth,
  };
}

export function qualityKey(tier: QualityTier): string {
  return tier.pinBandwidth ? `quality:${tier.width}x${tier.height}:${tier.pinBandwidth}` : `quality:${rate(tier)}`;
}

export function serializeOverride(override: QualityOverride): string {
  if (override === 'auto') return 'auto';
  const size = override.width ? `${override.width}x${override.height}` : String(override.height);
  return `tier:${size}:${override.bandwidth}`;
}

export function parseOverride(value: unknown): QualityOverride | null {
  if (value === 'auto') return 'auto';
  if (typeof value !== 'string') return null;
  const match = /^tier:(?:([1-9]\d*)x)?(\d+):(\d+)$/.exec(value);
  if (!match) return null;
  const bandwidth = parseInt(match[3], 10);
  return bandwidth > 0 ? {
    ...(match[1] ? { width: parseInt(match[1], 10) } : {}),
    height: parseInt(match[2], 10), bandwidth,
  } : null;
}

export function qualityRule(setting: VideoQuality, override: QualityOverride | null): QualityRule {
  if (override === 'auto') return { kind: 'auto' };
  if (override) return { kind: 'tier', ...override };
  if (setting === 'highest' || setting === 'lowest' || setting === 'auto') return { kind: setting };
  return { kind: 'max', height: CAP_HEIGHT[setting] ?? 0 };
}

/**
 * Whether the rule needs the stream's variants before playback starts.
 * startRoundsUp: the TV starts on the first variant at or above `start`
 * (webOS 4), so Highest names the top tier instead of a start above them all.
 */
export function needsTiers(rule: QualityRule, startRoundsUp = false): boolean {
  return rule.kind === 'lowest' || rule.kind === 'max' || rule.kind === 'tier'
    || (startRoundsUp && rule.kind === 'highest');
}

// The rate the TV ranks variants by: AVERAGE-BANDWIDTH when the master has it.
export function tierRate(tier: QualityTier): number {
  return rate(tier);
}

function rate(tier: QualityTier): number {
  return tier.averageBandwidth || tier.bandwidth;
}

function low(tier: QualityTier): number {
  return Math.min(tier.bandwidth, rate(tier));
}

function high(tier: QualityTier): number {
  return Math.max(tier.bandwidth, rate(tier));
}

type TierSource = Pick<StreamVariant, 'width' | 'height' | 'bandwidth' | 'averageBandwidth'>
  & { videoCodec?: string };

function hasVideo(variant: TierSource): boolean {
  return variant.height > 0 || !!variant.videoCodec;
}

// Native caps must see every variant, even when menu rates coincide.
export function videoVariants(variants: readonly TierSource[]): QualityTier[] {
  // An audio-only variant beside video ones would pin a black screen.
  const video = variants.some(hasVideo);
  const tiers: QualityTier[] = [];
  for (const variant of variants) {
    if (video && !hasVideo(variant)) continue;
    const tier: QualityTier = {
      width: variant.width,
      height: variant.height,
      bandwidth: variant.bandwidth || 0,
      averageBandwidth: variant.averageBandwidth || 0,
    };
    if (rate(tier) <= 0) continue;
    tiers.push(tier);
  }
  return tiers.sort((a, b) => rate(a) - rate(b));
}

/** One menu row per selectable rate, lowest first. */
export function qualityTiers(variants: readonly TierSource[]): QualityTier[] {
  const seen = new Set<number>();
  return videoVariants(variants).filter(tier => {
    if (seen.has(rate(tier))) return false;
    seen.add(rate(tier));
    return true;
  });
}

// MSE can select different pictures at the same rate, unlike the native bps API.
export function mseQualityTiers(tiers: QualityTier[]): QualityTier[] {
  const seen = new Set<string>();
  return tiers.filter(tier => {
    const key = qualityKey(tier);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The tier a pinned pick resolves to in this stream, or -1. */
export function tierIndex(rule: QualityRule, tiers: readonly QualityTier[]): number {
  if (!tiers.length) return -1;
  if (rule.kind === 'lowest') return 0;
  if (rule.kind !== 'tier') return -1;
  const matchWidth = rule.width && tiers.some(tier => tier.width === rule.width && tier.height === rule.height);
  const matches = (tier: QualityTier) => tier.height === rule.height && (!matchWidth || tier.width === rule.width);
  const pickRate = (tier: QualityTier) => !rule.width && !tier.audioRates
    ? tier.bandwidth : tier.pinBandwidth ?? tier.bandwidth;
  const exact = tiers.findIndex(tier => matches(tier) && pickRate(tier) === rule.bandwidth);
  if (exact >= 0) return exact;
  if (!rule.width) {
    const legacy = tiers.filter(tier => matches(tier) && tier.audioRates?.includes(rule.bandwidth));
    if (legacy.length === 1) return tiers.indexOf(legacy[0]);
  }
  let best = -1;
  let distance = Infinity;
  tiers.forEach((tier, index) => {
    if (!matches(tier)) return;
    const delta = Math.abs(pickRate(tier) - rule.bandwidth);
    if (delta < distance) {
      best = index;
      distance = delta;
    }
  });
  if (best >= 0) return best;
  for (let index = tiers.length - 1; index >= 0; index--) {
    if (tiers[index].height && tiers[index].height <= rule.height) return index;
  }
  return 0;
}

function range(tiers: readonly QualityTier[], minimum: number, maximum: number): BpsOption | null {
  const option: BpsOption = {};
  if (tiers.some(tier => low(tier) < minimum)) option.minimum = minimum;
  if (tiers.some(tier => high(tier) > maximum)) option.maximum = maximum;
  return option.minimum === undefined && option.maximum === undefined ? null : option;
}

// The TV accepts one interval and may rank by either peak or average.
// Each rate belonging to an over-cap video splits the available intervals.
function cappedRange(tiers: readonly QualityTier[], height: number): BpsOption | null {
  const blocked = new Set<number>();
  const points: { value: number; peak: boolean }[] = [];
  let fallback: QualityTier | undefined;
  for (const tier of tiers) {
    if (nominalHeight(tier.width, tier.height) > height) {
      blocked.add(tier.bandwidth);
      blocked.add(rate(tier));
    } else if (!fallback) {
      fallback = tier;
    }
    points.push({ value: tier.bandwidth, peak: true }, { value: rate(tier), peak: false });
  }
  if (!blocked.size) return null;
  points.sort((a, b) => a.value - b.value);
  let peaks = 0;
  let averages = 0;
  let start = 0;
  let best: { min: number; max: number; count: number } | undefined;
  for (const { value, peak } of points) {
    if (blocked.has(value)) {
      peaks = averages = 0;
      continue;
    }
    if (!peaks && !averages) start = value;
    if (peak) peaks++;
    else averages++;
    // Preserve adaptive choice without leaving either ranking empty.
    if (peaks && averages && (!best || peaks + averages > best.count)) {
      best = { min: start, max: value, count: peaks + averages };
    }
  }
  if (best) return range(tiers, best.min, best.max);
  // Inseparable rates: keep a playable choice under either ranking.
  const tier = fallback ?? tiers[0];
  return range(tiers, low(tier), high(tier));
}

/** The mediaOption bps for a rule; null leaves the TV's own choice. */
export function bpsOption(rule: QualityRule, tiers: readonly QualityTier[]): BpsOption | null {
  if (rule.kind === 'auto') return null;
  // webOS 4 starts on the first variant at or above start, so a known top
  // tier is named rather than left to a start above every variant.
  if (rule.kind === 'highest') {
    return { start: tiers.length ? low(tiers[tiers.length - 1]) : HIGHEST_START_BPS };
  }
  if (tiers.length < 2) return null;
  if (rule.kind === 'max') return cappedRange(tiers, rule.height);
  const tier = tiers[tierIndex(rule, tiers)];
  return range(tiers, low(tier), high(tier));
}

/** The tiers inside a bps range, as indices; every tier when there is none. */
export function tiersInRange(bps: BpsOption | null, tiers: readonly QualityTier[]): number[] {
  const indices: number[] = [];
  tiers.forEach((tier, index) => {
    const value = rate(tier);
    if (bps?.minimum !== undefined && value < bps.minimum) return;
    if (bps?.maximum !== undefined && value > bps.maximum) return;
    indices.push(index);
  });
  return indices;
}

export function capHeight(quality: VideoQuality): number {
  return CAP_HEIGHT[quality] ?? 0;
}
