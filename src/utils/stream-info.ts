import type { AudioTrackOption, SubtitleTrackOption } from '../types';
import { t } from '../i18n';
import { audioLanguageKey } from './audio-tracks';

interface AudioRendition {
  language: string;
  atmos: boolean;
}

export type StreamVariant = {
  width: number; height: number; videoCodec: string; audioCodec: string;
  atmos: boolean; videoRange: string; frameRate: number;
  mixedAtmos?: AudioRendition[];
  /** Peak bits per second (HLS BANDWIDTH, DASH @bandwidth); 0 when absent. */
  bandwidth?: number;
  /** HLS AVERAGE-BANDWIDTH; 0 when absent. */
  averageBandwidth?: number;
};
export type ResolutionBadge = { label: string; tier: 'uhd' | 'fhd' | 'hd' | 'sd' };

// Container-header readout for VOD, produced by the media-probe parsers. Fields
// feed the existing helpers: `videoCodec`/`audioCodec` are fourCC keys for
// `codecName()`, `hdr` is a VIDEO-RANGE string for `hdrLabel()` ('PQ'/'HLG'/''),
// `fps` for `frameRateLabel()`. Any field may be zero/'' when the header omits it.
export interface MediaInfo {
  videoCodec: string;
  audioCodec: string;
  width: number;
  height: number;
  fps: number;
  hdr: string;
}

const STANDARD_HEIGHTS = [4320, 2160, 1440, 1080, 720, 480];

/** The height a picture this wide has in 16:9. A widescreen film leaves out its
 *  black bars, so 3832x1600 is a 4K picture and 1920x802 a 1080p one. */
export function nominalHeight(width: number, height: number): number {
  const wide = width * 9 / 16;
  const full = height && wide > height ? wide : height;
  // Encoders also trim or add a few lines and columns.
  const near = (value: number) => STANDARD_HEIGHTS.find(standard => Math.abs(value - standard) <= standard * 0.02);
  // A cinema or ultrawide size, such as 2048x1080, goes by its height.
  return near(full) ?? near(height) ?? Math.round(full);
}

// Resolution tier by nominal height. 0/falsy → null (resolution not known yet).
export function resolutionBadge(height: number): ResolutionBadge | null {
  if (!height) return null;
  if (height >= 2160) return { label: '4K', tier: 'uhd' };
  if (height >= 1440) return { label: '1440p', tier: 'fhd' };
  if (height >= 1080) return { label: '1080p', tier: 'fhd' };
  if (height >= 720) return { label: '720p', tier: 'hd' };
  return { label: 'SD', tier: 'sd' };
}

// HLS VIDEO-RANGE → badge text. PQ (SMPTE 2084, HDR10-class) shows "HDR"; HLG
// keeps its own name; SDR/unknown → '' (no badge). Caller omits empty.
export function hdrLabel(videoRange: string): string {
  const r = videoRange.trim().toUpperCase();
  if (r === 'PQ') return 'HDR';
  if (r === 'HLG') return 'HLG';
  return '';
}

// ITU-T H.273 (CICP) transfer-characteristics code → VIDEO-RANGE token for
// hdrLabel(). Shared by the MP4 (`colr`) and MKV (`Colour`) header parsers.
export function hdrFromTransfer(transfer: number): string {
  if (transfer === 16) return 'PQ'; // SMPTE ST 2084
  if (transfer === 18) return 'HLG'; // ARIB STD-B67
  return '';
}

// FRAME-RATE → whole-number label (59.94 → "60", 23.976 → "24"); 0 → '' (unknown).
export function frameRateLabel(fps: number): string {
  return fps > 0 ? String(Math.round(fps)) : '';
}

// Codec registry — single source of truth for both classify() (video/audio
// split when parsing a master playlist) and codecName() (OSD label). Add a
// codec in ONE place and both stay in sync. Keys are the lower-cased first
// dot-segment of a CODECS token (RFC 6381 / MP4RA sample-entry fourCCs), so
// 'avc1.640028' → 'avc1' and the hyphenated 'ec-3' → 'ec-3'.
const CODECS: Record<string, { kind: 'video' | 'audio'; name: string }> = {
  avc1: { kind: 'video', name: 'H.264' }, avc3: { kind: 'video', name: 'H.264' },
  hvc1: { kind: 'video', name: 'HEVC' }, hev1: { kind: 'video', name: 'HEVC' },
  hevc: { kind: 'video', name: 'HEVC' }, // hls.js' normalized alias, not a manifest fourCC — defensive
  dvh1: { kind: 'video', name: 'Dolby Vision' }, dvhe: { kind: 'video', name: 'Dolby Vision' },
  dvav: { kind: 'video', name: 'Dolby Vision' }, dva1: { kind: 'video', name: 'Dolby Vision' },
  dav1: { kind: 'video', name: 'Dolby Vision' }, dvc1: { kind: 'video', name: 'Dolby Vision' },
  vvc1: { kind: 'video', name: 'VVC' }, vvi1: { kind: 'video', name: 'VVC' },
  vp09: { kind: 'video', name: 'VP9' }, vp9: { kind: 'video', name: 'VP9' },
  vp08: { kind: 'video', name: 'VP8' }, vp8: { kind: 'video', name: 'VP8' },
  av01: { kind: 'video', name: 'AV1' }, mp4v: { kind: 'video', name: 'MPEG-4' },
  mp4a: { kind: 'audio', name: 'AAC' },
  'ac-3': { kind: 'audio', name: 'Dolby Digital' }, 'ec-3': { kind: 'audio', name: 'Dolby Digital+' },
  'ac-4': { kind: 'audio', name: 'Dolby AC-4' }, mlpa: { kind: 'audio', name: 'Dolby TrueHD' },
  opus: { kind: 'audio', name: 'Opus' }, mp3: { kind: 'audio', name: 'MP3' }, flac: { kind: 'audio', name: 'FLAC' },
  dtsc: { kind: 'audio', name: 'DTS' }, dtse: { kind: 'audio', name: 'DTS' },
};

const fourcc = (token: string): string => token.trim().toLowerCase().split('.')[0];

function classify(token: string): 'video' | 'audio' | null {
  return CODECS[fourcc(token)]?.kind ?? null;
}

// Parse master EXT-X-STREAM-INF lines into one variant each: RESOLUTION=WxH
// (0/0 when absent), the first video + first audio CODECS token (raw), VIDEO-RANGE,
// FRAME-RATE, and the Dolby Atmos flag. Atmos (Joint Object Coding) is signalled by
// CHANNELS="…/JOC" — almost always on the demuxed EXT-X-MEDIA audio rendition, which
// the variant only points at via AUDIO="group"; we also honour an inline CHANNELS.
export function parseVariants(manifest: string): StreamVariant[] {
  const lines = manifest.split(/\r?\n/);
  const audioGroups = new Map<string, AudioRendition[]>();
  for (const line of lines) {
    if (!line.startsWith('#EXT-X-MEDIA:') || !/TYPE=AUDIO/i.test(line)) continue;
    const grp = line.match(/GROUP-ID="([^"]*)"/i);
    const chan = line.match(/CHANNELS="([^"]*)"/i);
    if (!grp) continue;
    const group = audioGroups.get(grp[1]) ?? [];
    const language = line.match(/[:,]LANGUAGE="([^"]*)"/i)?.[1] ?? '';
    group.push({ language: audioLanguageKey(language), atmos: /\bJOC\b/i.test(chan?.[1] ?? '') });
    audioGroups.set(grp[1], group);
  }

  const variants: StreamVariant[] = [];
  for (const line of lines) {
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const res = line.match(/RESOLUTION=(\d+)x(\d+)/i);
    const cod = line.match(/CODECS="([^"]*)"/i);
    const chan = line.match(/CHANNELS="([^"]*)"/i);
    const aud = line.match(/AUDIO="([^"]*)"/i);
    const fps = line.match(/FRAME-RATE=([\d.]+)/i);
    const range = line.match(/VIDEO-RANGE=([A-Za-z]+)/i);
    const peak = line.match(/[:,]BANDWIDTH=(\d+)/i);
    const average = line.match(/AVERAGE-BANDWIDTH=(\d+)/i);
    let videoCodec = '';
    let audioCodec = '';
    if (cod) {
      for (const tok of cod[1].split(',')) {
        const kind = classify(tok);
        if (kind === 'video' && !videoCodec) videoCodec = tok.trim();
        else if (kind === 'audio' && !audioCodec) audioCodec = tok.trim();
      }
    }
    const group = aud ? audioGroups.get(aud[1]) : undefined;
    const hasJoc = group?.some(track => track.atmos);
    const mixed = hasJoc && group?.some(track => !track.atmos);
    variants.push({
      width: res ? parseInt(res[1], 10) : 0,
      height: res ? parseInt(res[2], 10) : 0,
      videoCodec,
      audioCodec,
      atmos: !mixed && (!!hasJoc || /\bJOC\b/i.test(chan?.[1] ?? '')),
      mixedAtmos: mixed ? group : undefined,
      videoRange: range ? range[1] : '',
      frameRate: fps ? parseFloat(fps[1]) : 0,
      bandwidth: peak ? parseInt(peak[1], 10) : 0,
      averageBandwidth: average ? parseInt(average[1], 10) : 0,
    });
  }
  return variants;
}

function variantAtmos(variant: StreamVariant, tracks: AudioTrackList | undefined): boolean {
  const group = variant.mixedAtmos;
  if (!group) return variant.atmos;
  if (!tracks || tracks.length !== group.length) return false;
  // Native alternates often lack language tags. Only use declaration order
  // when the count and all available language tags agree.
  let active = -1;
  for (let i = 0; i < tracks.length; i++) {
    const language = audioLanguageKey(tracks[i].language || '');
    if (language && language !== group[i].language) return false;
    if (tracks[i].enabled) {
      if (active !== -1) return false;
      active = i;
    }
  }
  return active !== -1 && group[active].atmos;
}

// Resolution alone cannot distinguish otherwise identical variants with different audio groups.
export function nativeAtmos(variants: StreamVariant[], picked: StreamVariant, tracks: AudioTrackList | undefined): boolean {
  return variants.every(variant => variant.width !== picked.width || variant.height !== picked.height
    || variantAtmos(variant, tracks));
}

// Exact resolution match against the real videoWidth/Height. Unknown size → null.
export function pickVariant(variants: StreamVariant[], width: number, height: number): StreamVariant | null {
  if (!width || !height) return null;
  return variants.find(v => v.width === width && v.height === height) || null;
}

// Friendly name from a CODECS token; '' for empty/unknown (caller omits it).
export function codecName(codec: string, atmos = false): string {
  const key = fourcc(codec);
  // UMS names the decoder rather than the MP4 sample entry.
  const token = key === 'aac' ? 'mp4a' : key === 'ac3' ? 'ac-3' : key === 'eac3' ? 'ec-3' : key;
  const name = CODECS[token]?.name ?? '';
  // A manifest's audio group can include both Atmos and non-Atmos codecs.
  return atmos && (token === 'ec-3' || token === 'ac-4' || token === 'mlpa') ? `${name} Atmos` : name;
}

// Default layouts, not the TV's speaker configuration. JOC counts objects.
export function surroundLabel(channels: string | number | undefined): string {
  if (channels === 6 || channels === '6') return '5.1';
  if (channels === 8 || channels === '8') return '7.1';
  return '';
}

export function audioSummary(tracks: AudioTrackOption[]): string {
  if (!tracks.length) return '';
  // Audio has no "off" state — if no track is flagged active yet (the flag can
  // lag at tune-in), fall back to the first/default track, which is what plays.
  const active = tracks.find(t => t.active) ?? tracks[0];
  const label = active.label || t('player.audioTrack');
  return tracks.length > 1 ? `${label} (${tracks.length})` : label;
}

export function subtitleSummary(tracks: SubtitleTrackOption[]): string {
  if (!tracks.length) return '';
  const active = tracks.find(t => t.active);
  const label = active ? (active.label || t('settings.on')) : t('common.off');
  // A running translation's progress.
  const base = active?.detail ? `${label} · ${active.detail}` : label;
  return tracks.length > 1 ? `${base} (${tracks.length})` : base;
}
