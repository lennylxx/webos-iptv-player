export interface CatalogOptions {
  ratings?: 'both' | 'five-based';
  seasons?: boolean;
  mediaInfo?: boolean;
  movieDataOnly?: boolean;
}

export function catalogMetadata(origin: string, options: CatalogOptions) {
  return {
    added: '1709900000', genre: 'Genre 1', language: 'l1', backdrop_path: [origin + '/art/backdrop.svg'],
    rating_5based: 4.2, ...(options.ratings === 'five-based' ? {} : { rating: '8.4' }),
  };
}

// Advertised specs are independent of the tiny local playback sample.
export function mediaInfo(id: number) {
  if (id === 14) return {};
  if (id === 15) return { video: { width: 'unknown', height: null }, audio: [], bitrate: '' };
  const uhd = id === 11 || id === 12;
  const channels = id === 12 ? 8 : id === 11 ? 6 : 2;
  const bitrate = uhd ? 12000 : 2000;
  return {
    bitrate,
    video: {
      codec_name: uhd ? 'hevc' : 'h264', profile: uhd ? 'Main 10' : 'High',
      width: uhd ? 3840 : id === 13 ? 1280 : 1920, height: uhd ? 2160 : id === 13 ? 720 : 1080,
      pix_fmt: uhd ? 'yuv420p10le' : 'yuv420p', bits_per_raw_sample: uhd ? '10' : '8',
      avg_frame_rate: '25/1', display_aspect_ratio: '16:9', bit_rate: String(bitrate * 1000),
      ...(id === 12 ? { color_transfer: 'smpte2084', color_primaries: 'bt2020' } : {}),
    },
    audio: {
      duration: '600.000000',
      codec_name: channels === 8 ? 'eac3' : channels === 6 ? 'ac3' : 'aac',
      channels, channel_layout: channels === 8 ? '7.1' : channels === 6 ? '5.1' : 'stereo',
      sample_rate: '48000', bit_rate: '128000', tags: { language: 'l1' }, disposition: { default: 1 },
    },
  };
}
