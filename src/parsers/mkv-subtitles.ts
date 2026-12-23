// Pure Matroska readers for text subtitles muxed into an MKV. The native webOS
// pipeline doesn't surface them as textTracks, so the app reads them itself
// without downloading the file: the header names the tracks and points at the
// Cues index, the Cues give every subtitle block's position, and each block is
// a small range read.

const EL = {
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Seek: 0x4dbb,
  SeekID: 0x53ab,
  SeekPosition: 0x53ac,
  Info: 0x1549a966,
  TimecodeScale: 0x2ad7b1,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackType: 0x83,
  CodecID: 0x86,
  Name: 0x536e,
  Language: 0x22b59c,
  LanguageIETF: 0x22b59d,
  FlagDefault: 0x88,
  FlagForced: 0x55aa,
  ContentEncodings: 0x6d80,
  ContentEncoding: 0x6240,
  ContentEncodingScope: 0x5032,
  ContentEncodingType: 0x5033,
  ContentCompression: 0x5034,
  ContentCompAlgo: 0x4254,
  ContentCompSettings: 0x4255,
  Cluster: 0x1f43b675,
  Cues: 0x1c53bb6b,
  CuePoint: 0xbb,
  CueTime: 0xb3,
  CueTrackPositions: 0xb7,
  CueTrack: 0xf7,
  CueClusterPosition: 0xf1,
  CueRelativePosition: 0xf0,
  CueDuration: 0xb2,
  BlockGroup: 0xa0,
  Block: 0xa1,
  BlockDuration: 0x9b,
  SimpleBlock: 0xa3,
};

const TRACK_TYPE_SUBTITLE = 17;
const TEXT_CODEC = 'S_TEXT/UTF8';
// A Cluster's header is its 4-byte ID plus a 1–8 byte size.
export const CLUSTER_HEADER_MIN = 5;
export const CLUSTER_HEADER_MAX = 12;

/** How a track's block payloads are stored: zlib-compressed, or with a common prefix stripped. */
export type MkvContentEncoding = { kind: 'zlib' } | { kind: 'strip'; prefix: Uint8Array };

export interface MkvSubtitleTrack {
  number: number;
  name: string;
  /** Matroska's ISO 639-2 code (`eng` when the track declares none), or a BCP 47 tag. */
  language: string;
  isDefault: boolean;
  isForced: boolean;
  encoding?: MkvContentEncoding;
}

export interface MkvAudioTrack {
  language: string;
  isDefault: boolean;
}

export interface MkvSubtitleHeader {
  /** File offset of the Segment's data, which every Segment position counts from. */
  segmentStart: number;
  /** Nanoseconds per timestamp tick. */
  timecodeScale: number;
  /** File offset of the Cues element, or -1 when the SeekHead doesn't name one. */
  cuesPosition: number;
  /** File offset of a second SeekHead the first one points to, or -1. */
  nextSeekHead: number;
  /** Bytes from a Cluster's start to its data, read from the first Cluster seen; 0 when none. */
  clusterHeader: number;
  tracks: MkvSubtitleTrack[];
  /** The audio tracks, in the file's track order. */
  audioTracks: MkvAudioTrack[];
}

export interface MkvSubtitleCuePoint {
  /** Seconds. */
  time: number;
  /** Seconds; 0 when the index doesn't say. */
  duration: number;
  /** File offset of the block's Cluster. */
  cluster: number;
  /** Bytes from the Cluster's data to the block. */
  relative: number;
}

type Element = { id: number; start: number; end: number };

function vintLength(first: number): number {
  for (let i = 0; i < 8; i++) {
    if (first & (0x80 >> i)) return i + 1;
  }
  return 0;
}

// Element IDs keep their marker bits, sizes don't. An unknown size, or one past
// the buffer, spans to `end`, so a truncated element still reads what is there.
function readElement(b: Uint8Array, pos: number, end: number): (Element & { next: number }) | null {
  const idLen = vintLength(b[pos]);
  if (idLen === 0 || idLen > 4 || pos + idLen > end) return null;
  let id = 0;
  for (let i = 0; i < idLen; i++) id = id * 256 + b[pos + i];
  const p = pos + idLen;
  if (p >= end) return null;
  const sizeLen = vintLength(b[p]);
  if (sizeLen === 0 || p + sizeLen > end) return null;
  let size = b[p] & (0xff >> sizeLen);
  let unknown = size === (0xff >> sizeLen);
  for (let i = 1; i < sizeLen; i++) {
    size = size * 256 + b[p + i];
    if (b[p + i] !== 0xff) unknown = false;
  }
  const start = p + sizeLen;
  const declaredEnd = start + size;
  return { id, start, end: unknown ? end : Math.min(declaredEnd, end), next: unknown ? end : declaredEnd };
}

function eachElement(b: Uint8Array, start: number, end: number, visit: (el: Element & { next: number }) => void): void {
  let pos = start;
  while (pos < end) {
    const el = readElement(b, pos, end);
    if (!el) break;
    visit(el);
    if (el.next <= pos) break;
    pos = el.next;
  }
}

function readUint(b: Uint8Array, start: number, end: number): number {
  let v = 0;
  for (let o = start; o < end; o++) v = v * 256 + b[o];
  return v;
}

function readAscii(b: Uint8Array, start: number, end: number): string {
  let s = '';
  for (let o = start; o < end && b[o] !== 0; o++) s += String.fromCharCode(b[o]);
  return s;
}

function readUtf8(b: Uint8Array, start: number, end: number): string {
  let stop = start;
  while (stop < end && b[stop] !== 0) stop++;
  return new TextDecoder('utf-8').decode(b.subarray(start, stop));
}

// The frames' encoding, or null for one the reader can't undo (encryption,
// another compression, or more than one encoding).
function parseEncoding(b: Uint8Array, el: Element): MkvContentEncoding | undefined | null {
  const encodings: Array<MkvContentEncoding | null> = [];
  eachElement(b, el.start, el.end, (encoding) => {
    if (encoding.id !== EL.ContentEncoding) return;
    let scope = 1;
    let type = 0;
    let algo = 0;
    let settings: Uint8Array | null = null;
    eachElement(b, encoding.start, encoding.end, (field) => {
      if (field.id === EL.ContentEncodingScope) scope = readUint(b, field.start, field.end);
      else if (field.id === EL.ContentEncodingType) type = readUint(b, field.start, field.end);
      else if (field.id === EL.ContentCompression) {
        eachElement(b, field.start, field.end, (comp) => {
          if (comp.id === EL.ContentCompAlgo) algo = readUint(b, comp.start, comp.end);
          else if (comp.id === EL.ContentCompSettings) settings = b.slice(comp.start, comp.end);
        });
      }
    });
    // Only an encoding of the frames changes what a block holds.
    if (!(scope & 1)) return;
    if (type !== 0) encodings.push(null);
    else if (algo === 0) encodings.push({ kind: 'zlib' });
    else if (algo === 3 && settings) encodings.push({ kind: 'strip', prefix: settings });
    else encodings.push(null);
  });
  if (!encodings.length) return undefined;
  return encodings.length === 1 ? encodings[0] : null;
}

const TRACK_TYPE_AUDIO = 2;

// A text subtitle track, an audio track, or null for any other.
function parseTrack(b: Uint8Array, el: Element): MkvSubtitleTrack | { audio: MkvAudioTrack } | null {
  let number = 0;
  let type = 0;
  let codec = '';
  let name = '';
  let language = 'eng';
  let ietf = '';
  let isDefault = true;
  let isForced = false;
  let encoding: MkvContentEncoding | undefined | null;
  eachElement(b, el.start, el.end, (child) => {
    switch (child.id) {
      case EL.TrackNumber: number = readUint(b, child.start, child.end); break;
      case EL.TrackType: type = readUint(b, child.start, child.end); break;
      case EL.CodecID: codec = readAscii(b, child.start, child.end); break;
      case EL.Name: name = readUtf8(b, child.start, child.end).trim(); break;
      case EL.Language: language = readAscii(b, child.start, child.end); break;
      case EL.LanguageIETF: ietf = readAscii(b, child.start, child.end); break;
      case EL.FlagDefault: isDefault = readUint(b, child.start, child.end) !== 0; break;
      case EL.FlagForced: isForced = readUint(b, child.start, child.end) !== 0; break;
      case EL.ContentEncodings: encoding = parseEncoding(b, child); break;
    }
  });
  if (type === TRACK_TYPE_AUDIO) return { audio: { language: ietf || language, isDefault } };
  if (type !== TRACK_TYPE_SUBTITLE || codec !== TEXT_CODEC || !number || encoding === null) return null;
  const track: MkvSubtitleTrack = { number, name, language: ietf || language, isDefault, isForced };
  if (encoding) track.encoding = encoding;
  return track;
}

/**
 * Reads the text subtitle tracks and the Cues position from the front of an
 * MKV, or null when the bytes hold no Segment or no Tracks.
 */
export function parseMkvSubtitleHeader(b: Uint8Array): MkvSubtitleHeader | null {
  let segment: Element | null = null;
  eachElement(b, 0, b.length, (el) => {
    if (el.id === EL.Segment && !segment) segment = el;
  });
  if (!segment) return null;
  const seg: Element = segment;
  let timecodeScale = 1000000;
  let cuesPosition = -1;
  let nextSeekHead = -1;
  let clusterHeader = 0;
  let tracks: MkvSubtitleTrack[] | null = null;
  let audioTracks: MkvAudioTrack[] = [];
  let pos = seg.start;
  while (pos < seg.end) {
    const el = readElement(b, pos, seg.end);
    if (!el) break;
    if (el.id === EL.Cluster) {
      clusterHeader = el.start - pos;
      break;
    }
    if (el.id === EL.SeekHead) {
      const seeks = readSeeks(b, el, seg.start);
      if (seeks.cues >= 0) cuesPosition = seeks.cues;
      if (seeks.seekHead >= 0 && nextSeekHead < 0) nextSeekHead = seeks.seekHead;
    } else if (el.id === EL.Info) {
      eachElement(b, el.start, el.end, (field) => {
        if (field.id === EL.TimecodeScale) timecodeScale = readUint(b, field.start, field.end) || timecodeScale;
      });
    } else if (el.id === EL.Tracks) {
      const found: MkvSubtitleTrack[] = [];
      audioTracks = [];
      eachElement(b, el.start, el.end, (entry) => {
        if (entry.id !== EL.TrackEntry) return;
        const track = parseTrack(b, entry);
        if (track && 'audio' in track) audioTracks.push(track.audio);
        else if (track) found.push(track);
      });
      tracks = found;
    }
    if (el.next <= pos) break;
    pos = el.next;
  }
  if (!tracks) return null;
  return { segmentStart: seg.start, timecodeScale, cuesPosition, nextSeekHead, clusterHeader, tracks, audioTracks };
}

function readSeeks(b: Uint8Array, el: Element, segmentStart: number): { cues: number; seekHead: number } {
  const found = { cues: -1, seekHead: -1 };
  eachElement(b, el.start, el.end, (seek) => {
    if (seek.id !== EL.Seek) return;
    let id = 0;
    let position = -1;
    eachElement(b, seek.start, seek.end, (field) => {
      if (field.id === EL.SeekID) id = readUint(b, field.start, field.end);
      else if (field.id === EL.SeekPosition) position = readUint(b, field.start, field.end);
    });
    if (position < 0) return;
    if (id === EL.Cues) found.cues = segmentStart + position;
    else if (id === EL.SeekHead) found.seekHead = segmentStart + position;
  });
  return found;
}

/** The Cues position a SeekHead at the start of `b` names, or -1. */
export function parseMkvSeekHeadCues(b: Uint8Array, segmentStart: number): number {
  const el = readElement(b, 0, b.length);
  return el && el.id === EL.SeekHead ? readSeeks(b, el, segmentStart).cues : -1;
}

/** The Cues element's total length (header included) from its first bytes, or 0. */
export function mkvCuesLength(b: Uint8Array): number {
  const el = readElement(b, 0, Number.MAX_SAFE_INTEGER);
  if (!el || el.id !== EL.Cues || el.next === Number.MAX_SAFE_INTEGER) return 0;
  return el.next;
}

/**
 * Every indexed block of `track`, in time order. Blocks the index doesn't
 * locate within their Cluster are left out, since finding them would mean
 * reading the Cluster.
 */
export function parseMkvSubtitleCues(
  b: Uint8Array,
  header: Pick<MkvSubtitleHeader, 'segmentStart' | 'timecodeScale'>,
  track: number,
): MkvSubtitleCuePoint[] {
  const cues = readElement(b, 0, b.length);
  if (!cues || cues.id !== EL.Cues) return [];
  const scale = header.timecodeScale / 1e9;
  const out: MkvSubtitleCuePoint[] = [];
  eachElement(b, cues.start, cues.end, (point) => {
    if (point.id !== EL.CuePoint) return;
    let time = -1;
    eachElement(b, point.start, point.end, (field) => {
      if (field.id === EL.CueTime) {
        time = readUint(b, field.start, field.end);
        return;
      }
      if (field.id !== EL.CueTrackPositions || time < 0) return;
      let cueTrack = 0;
      let cluster = -1;
      let relative = -1;
      let duration = 0;
      eachElement(b, field.start, field.end, (pos) => {
        if (pos.id === EL.CueTrack) cueTrack = readUint(b, pos.start, pos.end);
        else if (pos.id === EL.CueClusterPosition) cluster = readUint(b, pos.start, pos.end);
        else if (pos.id === EL.CueRelativePosition) relative = readUint(b, pos.start, pos.end);
        else if (pos.id === EL.CueDuration) duration = readUint(b, pos.start, pos.end);
      });
      if (cueTrack !== track || cluster < 0 || relative < 0) return;
      out.push({
        time: time * scale,
        duration: duration * scale,
        cluster: header.segmentStart + cluster,
        relative,
      });
    });
  });
  out.sort((a, c) => a.time - c.time);
  return out;
}

export interface MkvSubtitleBlock {
  text: string;
  /** Seconds; 0 when the block doesn't say. */
  duration: number;
  /** The Cluster header length the block was found behind. */
  clusterHeader: number;
}

/** A block payload's text, or null when it can't be one (which rules out a misread). */
export type MkvPayloadDecoder = (payload: Uint8Array) => string | null;

// A track number vint, the 2-byte timecode and the flags come before the payload.
function blockPayload(b: Uint8Array, start: number, end: number, track: number): Uint8Array | null {
  const len = vintLength(b[start]);
  if (len === 0 || start + len + 3 > end) return null;
  let number = b[start] & (0xff >> len);
  for (let i = 1; i < len; i++) number = number * 256 + b[start + i];
  if (number !== track) return null;
  // Lacing never carries subtitles; a laced block isn't one we read.
  if (b[start + len + 2] & 0x06) return null;
  return b.subarray(start + len + 3, end);
}

function readBlockAt(
  b: Uint8Array,
  pos: number,
  track: number,
  scale: number,
  decode: MkvPayloadDecoder,
): Omit<MkvSubtitleBlock, 'clusterHeader'> | 'short' | null {
  const el = readElement(b, pos, b.length);
  if (!el) return null;
  if (el.id !== EL.SimpleBlock && el.id !== EL.BlockGroup) return null;
  if (el.next > b.length) return 'short';
  let payload: Uint8Array | null = null;
  let duration = 0;
  if (el.id === EL.SimpleBlock) {
    payload = blockPayload(b, el.start, el.end, track);
  } else {
    let blocks = 0;
    let fits = false;
    eachElement(b, el.start, el.end, (child) => {
      if (child.next === el.end) fits = true;
      if (child.id === EL.Block) {
        blocks++;
        payload = blockPayload(b, child.start, child.end, track);
      } else if (child.id === EL.BlockDuration) {
        duration = readUint(b, child.start, child.end) * scale;
      }
    });
    // A misread rarely lays out as exactly one Block whose children fill the group.
    if (blocks !== 1 || !fits) return null;
  }
  if (!payload) return null;
  const text = decode(payload);
  return text === null ? null : { text, duration };
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Strict UTF-8 text with no control characters other than tab and line breaks, or null. */
export function decodeSubtitleText(payload: Uint8Array): string | null {
  let stop = payload.length;
  while (stop > 0 && payload[stop - 1] === 0) stop--;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(0, stop));
  } catch {
    return null;
  }
  return CONTROL.test(text) ? null : text;
}

/**
 * Reads a subtitle block from bytes that start CLUSTER_HEADER_MIN bytes past
 * `cluster + relative`: the block sits behind a Cluster header of unknown
 * length, so each length is tried, `preferred` first. Returns 'short' when the
 * block runs past the bytes, null when none parses as a block of `track`.
 */
export function parseMkvSubtitleBlock(
  b: Uint8Array,
  track: number,
  timecodeScale: number,
  preferred = 0,
  decode: MkvPayloadDecoder = decodeSubtitleText,
): MkvSubtitleBlock | 'short' | null {
  const scale = timecodeScale / 1e9;
  const lengths: number[] = [];
  const known = preferred >= CLUSTER_HEADER_MIN && preferred <= CLUSTER_HEADER_MAX;
  if (known) lengths.push(preferred);
  for (let n = CLUSTER_HEADER_MAX; n >= CLUSTER_HEADER_MIN; n--) if (n !== preferred) lengths.push(n);
  let short = false;
  for (const length of lengths) {
    const found = readBlockAt(b, length - CLUSTER_HEADER_MIN, track, scale, decode);
    // The usual length running short means a long block, not another length.
    if (found === 'short' && known && length === preferred) return 'short';
    if (found === 'short') short = true;
    else if (found) return { ...found, clusterHeader: length };
  }
  return short ? 'short' : null;
}
