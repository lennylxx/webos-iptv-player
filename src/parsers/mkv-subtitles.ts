// Pure Matroska readers for text subtitles muxed into an MKV. The native webOS
// pipeline doesn't surface them as textTracks, so the app reads them itself
// without downloading the file: the header names the tracks and points at the
// Cues index, the Cues give every subtitle block's position, and each block is
// a small range read.

import { EL, eachElement, parseTrack, readElement, readUint, vintLength,
  type Element, type MkvSubtitleTrack } from '../../shared/mkv-tracks';
import type { EmbeddedAudioTrack } from '../../shared/inspection';
import { decodeSubtitleText } from '../utils/subtitle-decode';

// A Cluster's header is its 4-byte ID plus a 1–8 byte size.
export const CLUSTER_HEADER_MIN = 5;
export const CLUSTER_HEADER_MAX = 12;
const TAGS = 0x1254c367;

export interface MkvSubtitleHeader {
  /** File offset of the Segment's data, which every Segment position counts from. */
  segmentStart: number;
  /** Nanoseconds per timestamp tick. */
  timecodeScale: number;
  /** File offset of the Cues element, or -1 when the header doesn't locate it. */
  cuesPosition: number;
  /** The Cues element itself precedes the first Cluster. */
  cuesInFront?: boolean;
  /** File offset of a second SeekHead the first one points to, or -1. */
  nextSeekHead: number;
  /** Bytes from a Cluster's start to its data, read from the first Cluster seen; 0 when none. */
  clusterHeader: number;
  tracks: MkvSubtitleTrack[];
  /** The audio tracks, in the file's track order. */
  audioTracks: EmbeddedAudioTrack[];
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

function readUtf8(b: Uint8Array, start: number, end: number): string {
  let stop = start;
  while (stop < end && b[stop] !== 0) stop++;
  return new TextDecoder('utf-8').decode(b.subarray(start, stop));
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
  let cuesInFront = -1;
  let nextSeekHead = -1;
  let clusterHeader = 0;
  let tracks: MkvSubtitleTrack[] | null = null;
  let audioTracks: EmbeddedAudioTrack[] = [];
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
    } else if (el.id === EL.Cues) {
      cuesInFront = pos;
    } else if (el.id === EL.Info) {
      eachElement(b, el.start, el.end, (field) => {
        if (field.id === EL.TimecodeScale) timecodeScale = readUint(b, field.start, field.end) || timecodeScale;
      });
    } else if (el.id === EL.Tracks) {
      const found: MkvSubtitleTrack[] = [];
      audioTracks = [];
      eachElement(b, el.start, el.end, (entry) => {
        if (entry.id !== EL.TrackEntry) return;
        const track = parseTrack(b, entry, readUtf8);
        if (track && 'audio' in track) audioTracks.push(track.audio);
        else if (track) found.push(track);
      });
      tracks = found;
    }
    if (el.next <= pos) break;
    pos = el.next;
  }
  if (!tracks) return null;
  return {
    segmentStart: seg.start, timecodeScale, nextSeekHead, clusterHeader, tracks, audioTracks,
    ...(cuesInFront < 0 ? { cuesPosition } : { cuesPosition: cuesInFront, cuesInFront: true }),
  };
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

// A tail read can start inside a video frame. Accept only a complete index
// ending at EOF, or followed by the file's final Tags.
export function trailingMkvCues(bytes: Uint8Array, segmentStart?: number): Uint8Array | null {
  // When the whole file fits, skip frames and attachments by their declared sizes.
  if (segmentStart !== undefined) {
    let pos = segmentStart;
    while (pos < bytes.length) {
      const el = readElement(bytes, pos, bytes.length);
      if (!el || el.next > bytes.length) return null;
      if (el.id === EL.Cues && mkvCuesLength(bytes.subarray(pos))) return bytes.subarray(pos, el.next);
      pos = el.next;
    }
    return null;
  }
  for (let pos = bytes.length - 5; pos >= 0; pos--) {
    if (bytes[pos] !== (EL.Cues >>> 24)) continue;
    const length = mkvCuesLength(bytes.subarray(pos));
    if (!length || pos + length > bytes.length) continue;
    if (pos + length < bytes.length) {
      const tags = readElement(bytes, pos + length, bytes.length);
      if (tags?.id !== TAGS || tags.next !== bytes.length) continue;
    }
    return bytes.subarray(pos, pos + length);
  }
  return null;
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
