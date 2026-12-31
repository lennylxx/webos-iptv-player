import { hdrFromTransfer, readAscii, type MediaInfo } from './media-info';
import type { Mp4Movie } from './mp4-subtitles';
import type { EmbeddedAudioTrack, Tx3gStyle } from './inspection';

// Pure ISO-BMFF (MP4/MOV/M4V) header parser for VOD stream info. Walks the box
// tree down to each track's sample description, reading only what the video
// element cannot expose on webOS: codec fourCC, HDR transfer, and average fps.
// It stops before the large per-sample tables (stsz/stco), so a front range of
// the file is enough for a fast-start `moov`. Returns null when no video track
// is found (caller falls back to the element's resolution).

export const u32at = (b: Uint8Array, o: number): number =>
  b[o] * 0x1000000 + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
export const u16at = (b: Uint8Array, o: number): number => (b[o] << 8) + b[o + 1];
export const u64at = (b: Uint8Array, o: number): number => u32at(b, o) * 0x100000000 + u32at(b, o + 4);
const fourccAt = (b: Uint8Array, o: number): string =>
  String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

const isPrintableType = (t: string): boolean => /^[\x20-\x7e]{4}$/.test(t);

type BoxVisitor = (type: string, contentStart: number, contentEnd: number, complete: boolean, declaredEnd: number) => void;

// Iterate the boxes in [start, end), invoking `visit` for each. Tolerant of a
// truncated final box (content end is clamped to the buffer) and stops on the
// first structurally invalid header so a mid-buffer walk fails cleanly.
export function eachBox(b: Uint8Array, start: number, end: number, visit: BoxVisitor): void {
  let o = start;
  while (o + 8 <= end) {
    const size = u32at(b, o);
    const type = fourccAt(b, o + 4);
    if (!isPrintableType(type)) break;
    if (size !== 0 && size !== 1 && size < 8) break;
    let contentStart = o + 8;
    let boxEnd: number;
    if (size === 1) {
      if (o + 16 > end) break;
      boxEnd = o + u64at(b, o + 8);
      contentStart = o + 16;
    } else if (size === 0) {
      boxEnd = end;
    } else {
      boxEnd = o + size;
    }
    if (boxEnd < contentStart) break;
    visit(type, contentStart, Math.min(boxEnd, end), boxEnd <= end, boxEnd);
    o = boxEnd;
  }
}

export interface ForcedSource {
  number: number;
  language: string;
  group: number;
  forcedRefs: number[];
}

export interface Mp4AudioTail {
  audioIndex: number;
  start: number;
  end: number;
}

export function extendedLanguage(b: Uint8Array, start: number, end: number): string {
  if (end - start > 69 || end - start < 6 || u32at(b, start) !== 0) return '';
  const tag = readAscii(b, start + 4, end);
  return /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i.test(tag) && tag.toLowerCase() !== 'und' ? tag : '';
}

export interface Mp4TextTrack {
  number: number;
  tx3gStyle?: Tx3gStyle;
  isForced: boolean;
  group: number;
  codec: 'tx3g' | 'wvtt';
  timescale: number;
  language: string;
  label: Uint8Array;
  table: Uint8Array;
}

// The sample entry and styl overrides use the same 12-byte StyleRecord.
export function tx3gStyle(b: Uint8Array, at: number): Tx3gStyle {
  return { face: b[at + 6] & 7, size: b[at + 7], rgba: u32at(b, at + 8) };
}

function languageCode(packed: number): string {
  const code = String.fromCharCode(96 + ((packed >> 10) & 31), 96 + ((packed >> 5) & 31), 96 + (packed & 31));
  return /^[a-z]{3}$/.test(code) && code !== 'und' ? code : '';
}

function forcedRole(b: Uint8Array, start: number, end: number): boolean {
  const scheme = 'urn:mpeg:dash:role:2011';
  const role = 'forced-subtitle';
  return end - start === 4 + scheme.length + role.length + 2 && u32at(b, start) === 0
    && readAscii(b, start + 4, end) === scheme && readAscii(b, start + 5 + scheme.length, end) === role;
}

function parseSampleEntry(b: Uint8Array, start: number, end: number): { codec: string; width: number; height: number; hdr: string } {
  const codec = start + 8 <= end ? fourccAt(b, start + 4) : '';
  const content = start + 8; // skip the sample-entry box header (size + type)
  let width = 0;
  let height = 0;
  let hdr = '';
  if (content + 26 <= end) {
    width = u16at(b, content + 24);
    height = u16at(b, content + 26);
  }
  // Codec-config child boxes (colr, avcC, hvcC…) follow the 78-byte visual
  // sample-entry fixed fields.
  const childStart = content + 78;
  const entryEnd = Math.min(u32at(b, start) >= 8 ? start + u32at(b, start) : end, end);
  if (childStart < entryEnd) {
    eachBox(b, childStart, entryEnd, (type, cs, ce) => {
      if (type === 'colr' && cs + 8 <= ce && fourccAt(b, cs) === 'nclx') {
        hdr = hdrFromTransfer(u16at(b, cs + 6));
      }
    });
  }
  return { codec, width, height, hdr };
}

function parseStsdCodec(b: Uint8Array, start: number, end: number): { codec: string; width: number; height: number; hdr: string } {
  // stsd content: version+flags (4), entry_count (4), then the first sample entry.
  return parseSampleEntry(b, start + 8, end);
}

function countStttsSamples(b: Uint8Array, start: number, end: number): number {
  if (start + 8 > end) return 0;
  const entryCount = u32at(b, start + 4);
  let total = 0;
  let o = start + 8;
  for (let i = 0; i < entryCount && o + 8 <= end; i++) {
    total += u32at(b, o);
    o += 8;
  }
  return total;
}

export function parseMdhd(b: Uint8Array, start: number, end: number): { timescale: number; duration: number } {
  const version = b[start];
  if (version === 1) {
    if (start + 32 > end) return { timescale: 0, duration: 0 };
    return { timescale: u32at(b, start + 20), duration: u64at(b, start + 24) };
  }
  if (start + 20 > end) return { timescale: 0, duration: 0 };
  return { timescale: u32at(b, start + 12), duration: u32at(b, start + 16) };
}

export function emptyMp4Info(): MediaInfo {
  return { videoCodec: '', audioCodec: '', width: 0, height: 0, fps: 0, hdr: '' };
}

// Direct probes and proxy reads share the track walk. Only the proxy
// consumes the returned text table, before releasing its header buffer.
export function readMp4Track(
  info: MediaInfo, b: Uint8Array, start: number, end: number, prefix = false,
  audioTracks?: EmbeddedAudioTrack[], sources?: ForcedSource[],
): Mp4TextTrack | Mp4AudioTail | 'incomplete' | null {
  let handler = '';
  let number = 0;
  let lang = 0;
  let extended = '';
  let mediaEnd = 0;
  let minfEnd = 0;
  let enabled = false;
  let forced = false;
  let style: Tx3gStyle | undefined;
  let group = 0;
  const forcedRefs: number[] = [];
  let labelStart = 0;
  let labelEnd = 0;
  let tableStart = 0;
  let tableEnd = 0;
  let singleEntry = false;
  let descriptionComplete = false;
  let timingComplete = false;
  let timescale = 0;
  let duration = 0;
  let codec = '';
  let width = 0;
  let height = 0;
  let hdr = '';
  let samples = 0;

  eachBox(b, start, end, (type, cs, ce, complete, declaredEnd) => {
    if (type === 'tkhd') {
      enabled = cs + 4 <= ce && (b[cs + 3] & 1) !== 0;
      const id = cs + (b[cs] === 1 ? 20 : 12);
      if (id + 4 <= ce) number = u32at(b, id);
      const alternate = cs + (b[cs] === 1 ? 46 : 34);
      if (alternate + 2 <= ce) group = u16at(b, alternate);
    }
    if (type === 'udta' && complete) {
      eachBox(b, cs, ce, (name, from, to, whole) => {
        if (name === 'kind' && whole && forcedRole(b, from, to)) forced = true;
      });
    }
    if (type === 'tref' && complete) {
      eachBox(b, cs, ce, (name, from, to, whole) => {
        if (name !== 'forc' || !whole || (to - from) % 4) return;
        for (let i = from; i < to && forcedRefs.length < 16; i += 4) forcedRefs.push(u32at(b, i));
      });
    }
    if (type !== 'mdia') return;
    mediaEnd = declaredEnd;
    eachBox(b, cs, ce, (t2, cs2, ce2, wholeField, fieldEnd) => {
      if (t2 === 'hdlr') {
        if (cs2 + 12 <= ce2) handler = fourccAt(b, cs2 + 8);
        labelStart = Math.min(cs2 + 24, ce2);
        labelEnd = ce2;
      } else if (t2 === 'elng' && wholeField) {
        extended = extendedLanguage(b, cs2, ce2) || extended;
      } else if (t2 === 'mdhd') {
        ({ timescale, duration } = parseMdhd(b, cs2, ce2));
        const at = cs2 + (b[cs2] === 1 ? 32 : 20);
        if (at + 2 <= ce2) lang = u16at(b, at);
      } else if (t2 === 'minf') {
        minfEnd = fieldEnd;
        eachBox(b, cs2, ce2, (t3, cs3, ce3, complete) => {
          if (t3 !== 'stbl') return;
          if (complete) { tableStart = cs3; tableEnd = ce3; }
          eachBox(b, cs3, ce3, (t4, cs4, ce4, whole) => {
            if (t4 === 'stsd') {
              descriptionComplete = whole;
              ({ codec, width, height, hdr } = parseStsdCodec(b, cs4, ce4));
              const size = u32at(b, cs4 + 8);
              singleEntry = u32at(b, cs4 + 4) === 1 && size >= 16 && cs4 + 8 + size <= ce4;
              // The "some forced" flag alone does not make the whole track forced.
              if (singleEntry && codec === 'tx3g' && size >= 20 && (u32at(b, cs4 + 24) >>> 30) === 3) forced = true;
              if (singleEntry && codec === 'tx3g' && size >= 46) {
                const record = tx3gStyle(b, cs4 + 42);
                if (record.face || record.size || record.rgba) style = record;
              }
            } else if (t4 === 'stts') {
              timingComplete = whole;
              samples = countStttsSamples(b, cs4, ce4);
            }
          });
        });
      }
    });
  });

  const subtitle = /^(?:text|sbtl|subt|clcp)$/.test(handler);
  if (prefix && (!codec || !handler || !descriptionComplete || subtitle ||
      (handler === 'vide' && duration && !timingComplete))) return 'incomplete';
  const language = extended || languageCode(lang);
  // A supported forced track may be referenced by an unplayable full track.
  if (subtitle && number && group && language && forcedRefs.length && sources && sources.length < 16) {
    sources.push({ number, language, group, forcedRefs });
  }
  if (!codec) return null;
  if (handler === 'vide' && !info.videoCodec) {
    info.videoCodec = codec;
    info.width = width;
    info.height = height;
    info.hdr = hdr;
    info.fps = duration > 0 ? (samples * timescale) / duration : 0;
  } else if (handler === 'soun') {
    if (!info.audioCodec) info.audioCodec = codec;
    if (audioTracks && audioTracks.length < 32) {
      audioTracks.push({ language, isDefault: enabled });
      if (prefix && !extended && minfEnd && minfEnd < mediaEnd && mediaEnd > end) {
        return { audioIndex: audioTracks.length - 1, start: minfEnd, end: mediaEnd };
      }
    }
  } else if (subtitle && number && timescale && tableEnd && singleEntry && (codec === 'tx3g' || codec === 'wvtt')) {
    return { number, codec, timescale, language, isForced: forced, group, tx3gStyle: style,
      label: b.subarray(labelStart, labelEnd), table: b.subarray(tableStart, tableEnd) };
  }
  return null;
}

function parseMoov(b: Uint8Array, start: number, end: number, movie?: Mp4Movie): MediaInfo | null {
  const info = movie?.info ?? emptyMp4Info();
  // Edits use the movie clock even when mvhd follows the tracks.
  if (movie) eachBox(b, start, end, (type, cs, ce, complete) => {
    if (type === 'mvhd' && complete) movie.add(type, b.subarray(cs, ce), false);
  });
  eachBox(b, start, end, (type, cs, ce, complete) => {
    if (type !== 'trak') return;
    // A partial track can identify a codec but omit a trailing edit list.
    if (movie && complete) movie.add(type, b.subarray(cs, ce), false);
    else readMp4Track(info, b, cs, ce, false, movie?.audioTracks);
  });
  return info.videoCodec ? info : null;
}

function locateMoov(b: Uint8Array): { start: number; end: number } | null {
  let found: { start: number; end: number } | null = null;
  eachBox(b, 0, b.length, (type, cs, ce) => {
    if (type === 'moov' && !found) found = { start: cs, end: ce };
  });
  if (found) return found;
  // Tail buffer: it may start mid-`mdat`, so scan for the `moov` fourCC and take
  // the size from the 4 bytes before it.
  for (let i = 4; i + 8 <= b.length; i++) {
    if (b[i] === 0x6d && b[i + 1] === 0x6f && b[i + 2] === 0x6f && b[i + 3] === 0x76) {
      const size = u32at(b, i - 4);
      if (size >= 8) {
        const end = size === 0 ? b.length : Math.min(i - 4 + size, b.length);
        return { start: i + 4, end };
      }
    }
  }
  return null;
}

export function parseMp4Info(bytes: Uint8Array, movie?: Mp4Movie): MediaInfo | null {
  if (bytes.length < 16) return null;
  const moov = locateMoov(bytes);
  if (!moov) return null;
  return parseMoov(bytes, moov.start, moov.end, movie);
}
