export type ResolutionBadge = { label: string; tier: '8k' | 'uhd' | 'fhd' | 'hd' | 'sd' };

const STANDARD_HEIGHTS = [4320, 2160, 1440, 1080, 720, 576, 540, 480, 432, 360, 240];

/** The height a picture this wide has in 16:9. A widescreen film leaves out its
 *  black bars, so 3832x1600 is a 4K picture and 1920x802 a 1080p one. */
export function nominalHeight(width: number, height: number): number {
  if (!height) return 0;
  // DCI Scope uses the full cinema container width, not the 16:9 width.
  if (width === 2048 && height === 858) return 1080;
  if (width === 4096 && height === 1716) return 2160;
  const full = Math.max(height, width * 9 / 16);
  // Encoders also trim or add a few lines and columns.
  const near = (value: number) => STANDARD_HEIGHTS.find(standard => Math.abs(value - standard) <= standard * 0.02);
  // A cinema or ultrawide size, such as 2048x1080, goes by its height.
  return near(full) ?? near(height) ?? height;
}

export function resolutionBadge(width: number, height: number): ResolutionBadge | null {
  if (!height) return null;
  const nominal = nominalHeight(width, height);
  if (nominal < 720) return { label: 'SD', tier: 'sd' };
  return {
    label: resolutionName(nominal),
    tier: nominal >= 4320 ? '8k' : nominal >= 2160 ? 'uhd' : nominal >= 1080 ? 'fhd' : 'hd',
  };
}

/** "4K", "1080p"; '' when the variant declares no resolution. */
export function resolutionName(height: number): string {
  if (height >= 4320) return '8K';
  if (height >= 2160) return '4K';
  return height > 0 ? `${height}p` : '';
}
