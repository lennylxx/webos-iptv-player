import { describe, expect, it } from 'vitest';
import { unzlibSync } from 'fflate';
import { decodeSubtitleText } from '../utils/subtitle-decode';
import {
  CLUSTER_HEADER_MIN,
  mkvCuesLength,
  parseMkvSeekHeadCues,
  parseMkvSubtitleBlock,
  parseMkvSubtitleCues,
  parseMkvSubtitleHeader,
  trailingMkvCues,
} from './mkv-subtitles';
import { buildMkv, el, ID, type TestBlock, type TestTrack } from '../test/mkv-builder';

const VIDEO: TestTrack = { number: 1, type: 1, codec: 'V_MPEG4/ISO/AVC' };
const AUDIO_1: TestTrack = { number: 4, type: 2, codec: 'A_AC3', language: 'l3' };
const AUDIO_2: TestTrack = { number: 5, type: 2, codec: 'A_AC3', notDefault: true };
const TEXT_1: TestTrack = { number: 2, type: 17, codec: 'S_TEXT/UTF8', name: 'Track 1', language: 'l1' };
const TEXT_2: TestTrack = { number: 3, type: 17, codec: 'S_TEXT/UTF8', language: 'l2', forced: true };

const BLOCKS: TestBlock[] = [
  { track: 2, time: 1000, duration: 1500, text: 'Line 1' },
  { track: 3, time: 2000, duration: 500, text: 'Line 2' },
  { track: 2, time: 3000, text: 'Line 3' },
];

// The bytes a reader fetches for a cue point: from CLUSTER_HEADER_MIN past cluster + relative.
function blockBytes(file: Uint8Array, cluster: number, relative: number, length = 64): Uint8Array {
  const start = cluster + CLUSTER_HEADER_MIN + relative;
  return file.subarray(start, start + length);
}

describe('parseMkvSubtitleHeader', () => {
  it('lists the text subtitle tracks, the audio languages, and finds the Cues', () => {
    const mkv = buildMkv([VIDEO, AUDIO_1, TEXT_1, AUDIO_2, TEXT_2], BLOCKS);
    const header = parseMkvSubtitleHeader(mkv.bytes);
    expect(header).toEqual({
      segmentStart: mkv.segmentStart,
      timecodeScale: 1000000,
      cuesPosition: mkv.cuesPosition,
      nextSeekHead: -1,
      clusterHeader: 12,
      tracks: [
        { number: 2, name: 'Track 1', language: 'l1', isDefault: true, isForced: false },
        { number: 3, name: '', language: 'l2', isDefault: true, isForced: true },
      ],
      audioTracks: [{ language: 'l3', isDefault: true }, { language: 'eng', isDefault: false }],
    });
  });

  it('skips subtitle codecs it cannot draw as text and defaults the language', () => {
    const mkv = buildMkv([
      VIDEO,
      { number: 2, type: 17, codec: 'S_HDMV/PGS' },
      { number: 3, type: 17, codec: 'S_TEXT/ASS' },
      { number: 4, type: 17, codec: 'S_TEXT/UTF8' },
    ], []);
    expect(parseMkvSubtitleHeader(mkv.bytes)?.tracks.map(t => [t.number, t.language])).toEqual([[4, 'eng']]);
  });

  it.each([512, 35000])('rejects a truncated %i-byte style header without dropping other tracks', size => {
    const codecPrivate = '[Script Info]\n;' + 'x'.repeat(size - 15);
    const { bytes } = buildMkv([TEXT_1, { ...TEXT_2, codec: 'S_TEXT/ASS', codecPrivate }], []);
    const partial = bytes.subarray(0, bytes.indexOf(91) + 30);
    expect(parseMkvSubtitleHeader(partial)?.tracks.map(t => t.number)).toEqual([2]);
  });

  it('uses SSA background color for outlines and applies AlphaLevel to all colors', () => {
    const codecPrivate = [
      '[V4 Styles]', 'Format: Name, PrimaryColour, SecondaryColour, BackColour, AlphaLevel',
      'Style: Top,16777215,&H00FF00,255,128',
    ].join('\n');
    const { bytes } = buildMkv([{ ...TEXT_1, codec: 'S_TEXT/SSA', codecPrivate }], []);
    const header = parseMkvSubtitleHeader(bytes)?.tracks[0].assHeader;
    expect(header).toContain('OutlineColour');
    expect(header).toContain('&H80FFFFFF');
    expect(header).toContain('&H8000FF00');
    expect(header?.match(/&H800000FF/g)).toHaveLength(2);
  });

  it('maps SSA top and middle alignment to ASS and ignores oversized style headers', () => {
    const codecPrivate = '[V4 Styles]\nFormat: Name, Alignment, Fontsize\nStyle: Top,6,18\nStyle: Middle,10,24';
    const mkv = buildMkv([
      { ...TEXT_1, codec: 'S_TEXT/SSA', codecPrivate },
      { ...TEXT_2, codec: 'S_TEXT/ASS', codecPrivate: '[Script Info]\n' + 'x'.repeat(32768) },
    ], []);
    const tracks = parseMkvSubtitleHeader(mkv.bytes)?.tracks;
    expect(tracks).toHaveLength(1);
    expect(tracks?.[0].assHeader).toContain('Style: Top,8,18\nStyle: Middle,5,24');
  });

  it('reads how a track stores its payloads and skips encrypted tracks', () => {
    const mkv = buildMkv([
      VIDEO,
      { number: 2, type: 17, codec: 'S_TEXT/UTF8', encoding: 'zlib' },
      { number: 3, type: 17, codec: 'S_TEXT/UTF8', encoding: { strip: 'ab' } },
      { number: 4, type: 17, codec: 'S_TEXT/UTF8', encoding: 'encrypted' },
    ], []);
    const tracks = parseMkvSubtitleHeader(mkv.bytes)!.tracks;
    expect(tracks.map(t => t.number)).toEqual([2, 3]);
    expect(tracks[0].encoding).toEqual({ kind: 'zlib' });
    expect(tracks[1].encoding).toEqual({ kind: 'strip', prefix: new TextEncoder().encode('ab') });
  });

  it('follows a SeekHead that points to a second one naming the Cues', () => {
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS, { secondSeekHead: true });
    const header = parseMkvSubtitleHeader(mkv.bytes)!;
    expect(header.cuesPosition).toBe(-1);
    expect(parseMkvSeekHeadCues(mkv.bytes.subarray(header.nextSeekHead), header.segmentStart))
      .toBe(mkv.cuesPosition);
  });

  it('finds Cues before the first Cluster even without a SeekHead', () => {
    const tracks = el(ID.Tracks, []);
    const cues = el(ID.Cues, [el(ID.CuePoint, [])]);
    const cluster = el(ID.Cluster, []);
    const bytes = el(ID.Segment, [tracks, cues, cluster]);
    const header = parseMkvSubtitleHeader(bytes);
    expect(header?.cuesPosition).toBe(bytes.length - cues.length - cluster.length);
  });

  it('stops the header scan at the first Cluster when the SeekHead names no Cues', () => {
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS, { noSeek: true });
    expect(parseMkvSubtitleHeader(mkv.bytes)?.cuesPosition).toBe(-1);
  });

  it('returns null for bytes that are not an MKV', () => {
    expect(parseMkvSubtitleHeader(new Uint8Array([1, 2, 3, 4]))).toBeNull();
  });
});

describe('trailingMkvCues', () => {
  it('accepts a final Tags element after the Cues', () => {
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS, { noSeek: true });
    const cues = mkv.bytes.subarray(mkv.cuesPosition);
    expect(trailingMkvCues(el(ID.Segment, [cues, el(0x1254c367, [])]))).toEqual(cues);
  });

  it('skips a signature inside a frame and a Cues element of unknown size', () => {
    const embedded = el(ID.SimpleBlock, [el(ID.Cues, []), [0, 1, 2]]);
    expect(trailingMkvCues(embedded)).toBeNull();
    const unknown = el(ID.Cues, []);
    unknown[4] = 0xff;
    expect(trailingMkvCues(unknown)).toBeNull();
  });
});

describe('parseMkvSubtitleCues', () => {
  it('locates each block of a track in time order', () => {
    const mkv = buildMkv([VIDEO, TEXT_1, TEXT_2], BLOCKS);
    const header = parseMkvSubtitleHeader(mkv.bytes)!;
    const index = mkv.bytes.subarray(mkv.cuesPosition);
    expect(mkvCuesLength(index.subarray(0, 12))).toBe(index.length);

    const points = parseMkvSubtitleCues(index, header, 2);
    expect(points.map(p => p.time)).toEqual([1, 3]);
    for (const [i, point] of points.entries()) {
      const block = parseMkvSubtitleBlock(blockBytes(mkv.bytes, point.cluster, point.relative), 2, 1000000);
      expect(block).toMatchObject({ text: i ? 'Line 3' : 'Line 1', duration: i ? 0 : 1.5 });
    }
  });

  it('leaves out blocks the index does not place within their Cluster', () => {
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS, { noRelative: true });
    const header = parseMkvSubtitleHeader(mkv.bytes)!;
    expect(parseMkvSubtitleCues(mkv.bytes.subarray(mkv.cuesPosition), header, 2)).toEqual([]);
  });
});

describe('parseMkvSubtitleBlock', () => {
  it.each([1, 4, 8])('finds the block behind a Cluster size of %i bytes', (sizeLength) => {
    const mkv = buildMkv([VIDEO, TEXT_1], [{ track: 2, time: 500, duration: 250, text: 'Ç ş ü' }],
      { clusterSizeLength: sizeLength });
    const header = parseMkvSubtitleHeader(mkv.bytes)!;
    const [point] = parseMkvSubtitleCues(mkv.bytes.subarray(mkv.cuesPosition), header, 2);
    expect(parseMkvSubtitleBlock(blockBytes(mkv.bytes, point.cluster, point.relative), 2, 1000000))
      .toEqual({ text: 'Ç ş ü', duration: 0.25, clusterHeader: 4 + sizeLength });
  });

  it('asks for more bytes when the block runs past them', () => {
    const mkv = buildMkv([VIDEO, TEXT_1], [{ track: 2, time: 0, duration: 1, text: 'x'.repeat(300) }]);
    const header = parseMkvSubtitleHeader(mkv.bytes)!;
    const [point] = parseMkvSubtitleCues(mkv.bytes.subarray(mkv.cuesPosition), header, 2);
    expect(parseMkvSubtitleBlock(blockBytes(mkv.bytes, point.cluster, point.relative, 100), 2, 1000000, 12))
      .toBe('short');
  });

  it('keeps a long block at the usual header length instead of trying others', () => {
    // At the usual 12-byte header (offset 7) a BlockGroup runs past the bytes;
    // at offset 0 the bytes happen to read as a short SimpleBlock of the track.
    const bytes = new Uint8Array(20);
    bytes.set([0xa3, 0x85, 0x82, 0, 0, 0x80, 0x61]);
    bytes.set([0xa0, 0x41, 0x00], 7);
    expect(parseMkvSubtitleBlock(bytes, 2, 1000000, 12)).toBe('short');
    // With no usual length known, each is tried.
    expect(parseMkvSubtitleBlock(bytes, 2, 1000000)).toMatchObject({ text: 'a', clusterHeader: 5 });
  });

  it('decodes payloads through the track decoder', () => {
    const track: TestTrack = { number: 2, type: 17, codec: 'S_TEXT/UTF8', encoding: 'zlib' };
    const mkv = buildMkv([VIDEO, track], [{ track: 2, time: 0, duration: 1000, text: 'Line 1' }]);
    const header = parseMkvSubtitleHeader(mkv.bytes)!;
    const [point] = parseMkvSubtitleCues(mkv.bytes.subarray(mkv.cuesPosition), header, 2);
    expect(parseMkvSubtitleBlock(blockBytes(mkv.bytes, point.cluster, point.relative), 2, 1000000, 0,
      payload => decodeSubtitleText(unzlibSync(payload)))).toMatchObject({ text: 'Line 1' });
    // Read as plain text, compressed bytes don't pass for a line.
    expect(parseMkvSubtitleBlock(blockBytes(mkv.bytes, point.cluster, point.relative), 2, 1000000)).toBeNull();
  });

  it('rejects a block of another track', () => {
    const mkv = buildMkv([VIDEO, TEXT_1, TEXT_2], BLOCKS);
    const header = parseMkvSubtitleHeader(mkv.bytes)!;
    const [point] = parseMkvSubtitleCues(mkv.bytes.subarray(mkv.cuesPosition), header, 3);
    expect(parseMkvSubtitleBlock(blockBytes(mkv.bytes, point.cluster, point.relative), 2, 1000000)).toBeNull();
  });
});

describe('decodeSubtitleText', () => {
  it('accepts UTF-8 text with line breaks and drops trailing padding', () => {
    expect(decodeSubtitleText(new Uint8Array([...new TextEncoder().encode('Line 1\r\nş'), 0, 0]))).toBe('Line 1\r\nş');
  });

  it('rejects invalid UTF-8 and control characters', () => {
    expect(decodeSubtitleText(new Uint8Array([0xa0, 0x41]))).toBeNull();
    expect(decodeSubtitleText(new Uint8Array([0x41, 0x01, 0x42]))).toBeNull();
  });
});
