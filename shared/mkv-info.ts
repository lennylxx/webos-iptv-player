import { hdrFromTransfer, type MediaInfo } from './media-info';
import { EL, eachElement, readAscii, readUint } from './mkv-tracks';

// Pure MKV/WebM (EBML) header parser for VOD stream info. Reads the Tracks
// element near the front of the Segment for codec, resolution, HDR transfer and
// (when present) frame rate. Never scans Clusters, so a front range of the file
// is enough. Returns null when no video track is found.

// EBML CodecID → RFC-6381 fourCC key so codecName() is reused for the label.
const MKV_CODECS: Record<string, string> = {
  'V_MPEG4/ISO/AVC': 'avc1',
  'V_MPEGH/ISO/HEVC': 'hvc1',
  'V_AV1': 'av01',
  'V_VP9': 'vp09',
  'V_VP8': 'vp08',
  'V_MPEG4/ISO/ASP': 'mp4v',
  'A_AAC': 'mp4a',
  'A_AC3': 'ac-3',
  'A_EAC3': 'ec-3',
  'A_DTS': 'dtsc',
  'A_OPUS': 'opus',
  'A_FLAC': 'flac',
  'A_TRUEHD': 'mlpa',
  'A_MLP': 'mlpa',
  'A_MPEG/L3': 'mp3',
};

function mkvCodecToFourcc(id: string): string {
  const key = id.trim().toUpperCase();
  if (MKV_CODECS[key]) return MKV_CODECS[key];
  for (const prefix of Object.keys(MKV_CODECS)) {
    if (key.indexOf(prefix) === 0) return MKV_CODECS[prefix];
  }
  return '';
}

type TrackInfo = { kind: 'video' | 'audio'; codec: string; width: number; height: number; fps: number; hdr: string };

function locateSegment(b: Uint8Array): { start: number; end: number } | null {
  let found: { start: number; end: number } | null = null;
  eachElement(b, 0, b.length, el => {
    if (el.id === EL.Segment && !found) found = el;
  });
  return found;
}

function parseTrackEntry(b: Uint8Array, start: number, end: number): TrackInfo | null {
  let trackType = 0;
  let codecId = '';
  let width = 0;
  let height = 0;
  let hdr = '';
  let defaultDuration = 0;

  eachElement(b, start, end, field => {
    if (field.id === EL.TrackType) trackType = readUint(b, field.start, field.end);
    else if (field.id === EL.CodecID) codecId = readAscii(b, field.start, field.end);
    else if (field.id === EL.DefaultDuration) defaultDuration = readUint(b, field.start, field.end);
    else if (field.id === EL.Video) {
      eachElement(b, field.start, field.end, video => {
        if (video.id === EL.PixelWidth) width = readUint(b, video.start, video.end);
        else if (video.id === EL.PixelHeight) height = readUint(b, video.start, video.end);
        else if (video.id === EL.Colour) {
          eachElement(b, video.start, video.end, color => {
            if (color.id === EL.TransferCharacteristics) hdr = hdrFromTransfer(readUint(b, color.start, color.end));
          });
        }
      });
    }
  });

  const kind = trackType === 1 ? 'video' : trackType === 2 ? 'audio' : null;
  if (!kind) return null;
  const codec = mkvCodecToFourcc(codecId);
  if (!codec) return null;
  const fps = kind === 'video' && defaultDuration > 0 ? 1e9 / defaultDuration : 0;
  return { kind, codec, width, height, hdr, fps };
}

export function parseMkvInfo(bytes: Uint8Array): MediaInfo | null {
  const segment = locateSegment(bytes);
  if (!segment) return null;

  const info = emptyInfo();
  eachElement(bytes, segment.start, segment.end, el => {
    if (el.id === EL.Tracks) parseMkvTracksInfo(bytes.subarray(el.start, el.end), info);
  });
  return info.videoCodec ? info : null;
}

function emptyInfo(): MediaInfo {
  return { videoCodec: '', audioCodec: '', width: 0, height: 0, fps: 0, hdr: '' };
}

export function parseMkvTracksInfo(bytes: Uint8Array, info = emptyInfo()): MediaInfo | null {
  eachElement(bytes, 0, bytes.length, entry => {
    if (entry.id !== EL.TrackEntry) return;
    const t = parseTrackEntry(bytes, entry.start, entry.end);
    if (!t) return;
    if (t.kind === 'video' && !info.videoCodec) {
      info.videoCodec = t.codec;
      info.width = t.width;
      info.height = t.height;
      info.fps = t.fps;
      info.hdr = t.hdr;
    } else if (t.kind === 'audio' && !info.audioCodec) {
      info.audioCodec = t.codec;
    }
  });
  return info.videoCodec ? info : null;
}
