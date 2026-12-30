export const EL = {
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
  DefaultDuration: 0x23e383,
  Video: 0xe0,
  PixelWidth: 0xb0,
  PixelHeight: 0xba,
  Colour: 0x55b0,
  TransferCharacteristics: 0x55ba,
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

export type Element = { id: number; start: number; end: number };

export function vintLength(first: number): number {
  for (let i = 0; i < 8; i++) {
    if (first & (0x80 >> i)) return i + 1;
  }
  return 0;
}

// Element IDs keep their marker bits, sizes don't. An unknown size, or one past
// the buffer, spans to `end`, so a truncated element still reads what is there.
export function readElement(b: Uint8Array, pos: number, end: number): (Element & { next: number }) | null {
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

export function eachElement(b: Uint8Array, start: number, end: number, visit: (el: Element & { next: number }) => void): void {
  let pos = start;
  while (pos < end) {
    const el = readElement(b, pos, end);
    if (!el) break;
    visit(el);
    if (el.next <= pos) break;
    pos = el.next;
  }
}

export function readUint(b: Uint8Array, start: number, end: number): number {
  let v = 0;
  for (let o = start; o < end; o++) v = v * 256 + b[o];
  return v;
}

export function readAscii(b: Uint8Array, start: number, end: number): string {
  let s = '';
  for (let o = start; o < end && b[o] !== 0; o++) s += String.fromCharCode(b[o]);
  return s;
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
          else if (comp.id === EL.ContentCompSettings) settings = new Uint8Array(b.subarray(comp.start, comp.end));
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
export function parseTrack(
  b: Uint8Array, el: Element, readUtf8: (bytes: Uint8Array, start: number, end: number) => string,
): MkvSubtitleTrack | { audio: MkvAudioTrack } | null {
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
