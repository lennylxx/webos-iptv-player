// Builds small synthetic Matroska files for tests of the MKV subtitle reader.
import { zlibSync } from 'fflate';

type Part = Uint8Array | number[];

function concat(parts: Part[]): Uint8Array {
  const arrays = parts.map(part => part instanceof Uint8Array ? part : Uint8Array.from(part));
  const out = new Uint8Array(arrays.reduce((sum, a) => sum + a.length, 0));
  let at = 0;
  for (const a of arrays) {
    out.set(a, at);
    at += a.length;
  }
  return out;
}

function idBytes(id: number): number[] {
  const out: number[] = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) out.unshift(v & 0xff);
  return out;
}

/** An EBML size as a vint of `length` bytes (the smallest that fits by default). */
function sizeBytes(size: number, length = 0): number[] {
  let n = length;
  if (!n) for (n = 1; size >= Math.pow(2, 7 * n) - 1; n++);
  const out: number[] = [];
  let v = size;
  for (let i = 0; i < n; i++) {
    out.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  out[0] |= 0x80 >> (n - 1);
  return out;
}

export function el(id: number, body: Part | Part[], sizeLength = 0): Uint8Array {
  const data = Array.isArray(body) && body.length && typeof body[0] !== 'number'
    ? concat(body as Part[])
    : concat([body as Part]);
  return concat([idBytes(id), sizeBytes(data.length, sizeLength), data]);
}

export function uint(value: number, length = 0): number[] {
  let n = length;
  if (!n) for (n = 1; value >= Math.pow(256, n); n++);
  const out: number[] = [];
  let v = value;
  for (let i = 0; i < n; i++) {
    out.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return out;
}

export function str(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

export const ID = {
  EBML: 0x1a45dfa3,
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
  CodecPrivate: 0x63a2,
  Name: 0x536e,
  Language: 0x22b59c,
  FlagForced: 0x55aa,
  FlagDefault: 0x88,
  ContentEncodings: 0x6d80,
  ContentEncoding: 0x6240,
  ContentEncodingType: 0x5033,
  ContentCompression: 0x5034,
  ContentCompAlgo: 0x4254,
  ContentCompSettings: 0x4255,
  Cluster: 0x1f43b675,
  Timecode: 0xe7,
  BlockGroup: 0xa0,
  Block: 0xa1,
  BlockDuration: 0x9b,
  SimpleBlock: 0xa3,
  Cues: 0x1c53bb6b,
  CuePoint: 0xbb,
  CueTime: 0xb3,
  CueTrackPositions: 0xb7,
  CueTrack: 0xf7,
  CueClusterPosition: 0xf1,
  CueRelativePosition: 0xf0,
  CueDuration: 0xb2,
};

export interface TestTrack {
  number: number;
  type: number;
  codec: string;
  codecPrivate?: string;
  name?: string;
  language?: string;
  forced?: boolean;
  notDefault?: boolean;
  /** zlib-compressed payloads, a stripped common prefix, or encryption. */
  encoding?: 'zlib' | 'encrypted' | { strip: string };
}

function encodingEl(encoding: NonNullable<TestTrack['encoding']>): Uint8Array {
  if (encoding === 'encrypted') {
    return el(ID.ContentEncodings, [el(ID.ContentEncoding, [el(ID.ContentEncodingType, uint(1))])]);
  }
  const compression = encoding === 'zlib'
    ? [el(ID.ContentCompAlgo, uint(0))]
    : [el(ID.ContentCompAlgo, uint(3)), el(ID.ContentCompSettings, str(encoding.strip))];
  return el(ID.ContentEncodings, [el(ID.ContentEncoding, [el(ID.ContentCompression, compression)])]);
}

export interface TestBlock {
  track: number;
  /** Milliseconds. */
  time: number;
  /** Milliseconds; a SimpleBlock when absent. */
  duration?: number;
  cueDuration?: number;
  text: string;
}

export interface TestMkv {
  bytes: Uint8Array;
  segmentStart: number;
  cuesPosition: number;
}

export interface TestMkvOptions {
  /** Include video positions and select which subtitle blocks also have positions. */
  indexedSubtitles?: number[];
  omitCues?: boolean;
  /** Size length of every Cluster's size vint, so the Cluster header is 4 + this. */
  clusterSizeLength?: number;
  /** Leave the Cues out of the SeekHead. */
  noSeek?: boolean;
  /** Put the index before the first Cluster. */
  cuesFirst?: boolean;
  /** Leave CueRelativePosition out of the index. */
  noRelative?: boolean;
  /** Name the Cues only in a second SeekHead at the end, which the first one points to. */
  secondSeekHead?: boolean;
}

function encode(text: string, encoding: TestTrack['encoding']): Uint8Array {
  if (encoding === 'zlib') return zlibSync(str(text));
  if (encoding && encoding !== 'encrypted') return str(text.slice(encoding.strip.length));
  return str(text);
}

function block(b: TestBlock, clusterTime: number, encoding: TestTrack['encoding']): Uint8Array {
  const payload = concat([sizeBytes(b.track), uint(b.time - clusterTime, 2), [0x80], encode(b.text, encoding)]);
  if (b.duration === undefined) return el(ID.SimpleBlock, payload);
  return el(ID.BlockGroup, [el(ID.Block, payload), el(ID.BlockDuration, uint(b.duration))]);
}

/**
 * One Cluster per block, a video block ahead of each subtitle so the relative
 * position is never 0, and Cues indexing every subtitle block.
 */
export function buildMkv(tracks: TestTrack[], blocks: TestBlock[], options: TestMkvOptions = {}): TestMkv {
  const sizeLength = options.clusterSizeLength ?? 8;
  const trackEntries = tracks.map(t => el(ID.TrackEntry, [
    el(ID.TrackNumber, uint(t.number)),
    el(ID.TrackType, uint(t.type)),
    el(ID.CodecID, str(t.codec)),
    ...(t.codecPrivate ? [el(ID.CodecPrivate, str(t.codecPrivate))] : []),
    ...(t.name ? [el(ID.Name, str(t.name))] : []),
    ...(t.language ? [el(ID.Language, str(t.language))] : []),
    ...(t.forced ? [el(ID.FlagForced, uint(1))] : []),
    ...(t.notDefault ? [el(ID.FlagDefault, uint(0))] : []),
    ...(t.encoding ? [encodingEl(t.encoding)] : []),
  ]));
  const info = el(ID.Info, [el(ID.TimecodeScale, uint(1000000))]);
  const tracksEl = el(ID.Tracks, trackEntries);
  // The SeekHead's size doesn't depend on the position it holds (fixed 4 bytes).
  const seekHead = (position: number, id = ID.Cues) => el(ID.SeekHead, options.noSeek || options.omitCues ? [] : [
    el(ID.Seek, [el(ID.SeekID, idBytes(id)), el(ID.SeekPosition, uint(position, 4))]),
  ]);
  const front = seekHead(0).length + info.length + tracksEl.length;
  const clusters: Uint8Array[] = [];
  const positions: Array<{ block: TestBlock; cluster: number; video: number; relative: number }> = [];
  let at = front;
  for (const b of blocks) {
    const timecode = el(ID.Timecode, uint(b.time));
    const filler = el(ID.SimpleBlock, concat([sizeBytes(1), uint(0, 2), [0x80], [1, 2, 3]]));
    const encoding = tracks.find(t => t.number === b.track)?.encoding;
    const data = concat([timecode, filler, block(b, b.time, encoding)]);
    const cluster = el(ID.Cluster, data, sizeLength);
    positions.push({ block: b, cluster: at, video: timecode.length, relative: timecode.length + filler.length });
    clusters.push(cluster);
    at += cluster.length;
  }
  const index = (shift: number) => el(ID.Cues, positions.map((p, i) => {
    const location = (track: number, relative: number) => el(ID.CueTrackPositions, [
      el(ID.CueTrack, uint(track)), el(ID.CueClusterPosition, uint(p.cluster + shift, options.cuesFirst ? 4 : 0)),
      ...(options.noRelative ? [] : [el(ID.CueRelativePosition, uint(relative))]),
      ...(track === p.block.track && p.block.cueDuration ? [el(ID.CueDuration, uint(p.block.cueDuration))] : []),
    ]);
    const indexed = options.indexedSubtitles;
    return el(ID.CuePoint, [
      el(ID.CueTime, uint(p.block.time)),
      ...(indexed ? [location(1, p.video)] : []),
      ...(!indexed || indexed.includes(i) ? [location(p.block.track, p.relative)] : []),
    ]);
  }));
  const cues = index(0);
  let tail: Uint8Array[] = options.omitCues ? [] : [cues];
  let front0 = seekHead(at);
  if (options.cuesFirst && !options.omitCues) {
    at = front;
    front0 = seekHead(at);
    clusters.unshift(index(cues.length));
    tail = [];
  } else if (options.secondSeekHead && !options.omitCues) {
    const second = seekHead(at + seekHead(0).length);
    tail = [second, cues];
    front0 = seekHead(at, ID.SeekHead);
    at += second.length;
  }
  const body = concat([front0, info, tracksEl, ...clusters, ...tail]);
  const ebml = el(ID.EBML, [el(0x4282, str('matroska'))]);
  const segment = el(ID.Segment, body, 8);
  const segmentStart = ebml.length + 4 + 8;
  return { bytes: concat([ebml, segment]), segmentStart, cuesPosition: segmentStart + at };
}
