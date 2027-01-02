import { describe, expect, it, vi } from 'vitest';
import { buildMkv, el, ID, str, uint } from '../../../src/test/mkv-builder';
import type { InspectionCue, InspectionMode, InspectionUpdate } from '../shared/inspection';
import { parseMkvSubtitleCues } from '../../../src/parsers/mkv-subtitles';
import { VodInspector } from './inspection';
import { Observation } from './observation';
import { SubtitleDecoder } from './inspection-text';
import { deflateSync } from 'zlib';

const video = { number: 1, type: 1, codec: 'V_AV1' };
const subtitle = { number: 2, type: 17, codec: 'S_TEXT/UTF8', language: 'l1' };
const line = { track: 2, time: 1500, text: 'Line 1' };

function inspect(mode: InspectionMode = 'mkv') {
  const cues: InspectionCue[] = [];
  const updates: InspectionUpdate[] = [];
  const reader = new VodInspector(mode, update => {
    updates.push(update);
    if (update.cues) cues.push(...update.cues);
  });
  function read(bytes: Uint8Array, offset = 0, split = bytes.length) {
    const push = reader.response(offset);
    for (let i = 0; i < bytes.length; i += split) push(Buffer.from(bytes.subarray(i, i + split)));
    push(null);
  }
  return { reader, read, updates, cues };
}

function block(text: string, track = 2, relative = 0, flags = 0) {
  return el(ID.SimpleBlock, [[0x80 | track], uint(relative & 0xffff, 2), [flags], str(text)]);
}

function cluster(time: number, ...children: Uint8Array[]) {
  return el(ID.Cluster, [el(ID.Timecode, uint(time)), ...children]);
}

function file(...children: Uint8Array[]) {
  const entry = el(ID.TrackEntry, [
    el(ID.TrackType, [17]), el(ID.TrackNumber, [2]), el(ID.CodecID, str(subtitle.codec)),
  ]);
  return Buffer.from(el(ID.Segment, [
    el(ID.Info, [el(ID.TimecodeScale, uint(2000000))]), el(ID.Tracks, [entry]), ...children,
  ]));
}

describe('VOD response inspection', () => {
  it.each([
    { layout: 'full', indexedSubtitles: [0, 1, 2], omitCues: false },
    { layout: 'partial', indexedSubtitles: [0, 2], omitCues: false },
    { layout: 'video-only', indexedSubtitles: [], omitCues: false },
    { layout: 'absent', indexedSubtitles: [], omitCues: true },
  ])('extracts the same timed text with $layout Cues', ({ indexedSubtitles, omitCues }) => {
    const { bytes, segmentStart, cuesPosition } = buildMkv([video, subtitle], [
      { ...line, duration: 750 },
      { track: 2, time: 3000, text: 'Line 2' },
      { track: 2, time: 9000, text: 'Line 3', duration: 1250 },
    ], { indexedSubtitles, omitCues });
    const index = bytes.subarray(cuesPosition);
    const header = { segmentStart, timecodeScale: 1000000 };
    expect(index.length === 0).toBe(omitCues);
    expect(parseMkvSubtitleCues(index, header, 1)).toHaveLength(omitCues ? 0 : 3);
    expect(parseMkvSubtitleCues(index, header, 2)).toHaveLength(indexedSubtitles.length);

    const { read, cues } = inspect();
    read(bytes, 0, 3);
    expect(cues.map(({ track, text, start, end }) => ({ track, text, start, end }))).toEqual([
      { track: 2, text: 'Line 1', start: 1.5, end: 2.25 },
      { track: 2, text: 'Line 2', start: 3, end: 8 },
      { track: 2, text: 'Line 3', start: 9, end: 10.25 },
    ]);
  });

  it.each([70, 1024])('reuses buffers and bounds replay for a sustained stream of %i-byte cues', async length => {
    const header = Buffer.from(buildMkv([video, subtitle], []).bytes);
    const segment = header.indexOf(Buffer.from(uint(ID.Segment, 4)));
    // Unknown-sized Segment: replay one media chunk without building a movie in memory.
    header.fill(0xff, segment + 5, segment + 12);
    const media = el(ID.SimpleBlock, [[0x81, 0, 0, 0], new Uint8Array(64 * 1024)]);
    const chunk = Buffer.from(cluster(0, media, block('x'.repeat(length))));
    const session = new Observation('mkv');
    const push = session.tap(200, {})!;
    const retained = Math.min(512, Math.floor(128 * 1024 / length));
    const total = 2048;
    const offsets: number[] = [];
    const collect = (update: InspectionUpdate | null) => {
      for (const cue of update?.cues ?? []) offsets.push(cue.offset);
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      session.subscribe(collect);
      push(header);
      push(chunk);
      let allocations = 0;
      const Native = Uint8Array;
      vi.stubGlobal('Uint8Array', new Proxy(Native, {
        construct(target, args) {
          allocations++;
          return Reflect.construct(target, args);
        },
      }));
      try {
        for (let i = 1; i < total; i++) {
          if (i % 32 === 0) await new Promise<void>(resolve => setImmediate(resolve));
          push(chunk);
        }
      } finally {
        vi.unstubAllGlobals();
      }
      push(null);
      expect(allocations).toBe(0);
      vi.runAllTimers();
      expect(offsets).toHaveLength(retained);
      expect(offsets[retained - 1]).toBeGreaterThan(header.length + (total - 1) * chunk.length);
      const delivered = offsets.splice(0);
      session.subscribe(collect);
      vi.runAllTimers();
      expect(offsets).toEqual(delivered);
    } finally {
      session.stop();
      vi.useRealTimers();
    }
  });

  it('recovers unindexed subtitle clusters after a distant seek without waiting for the last one', () => {
    const parts = [0, 1, 2, 3, 4].map(i => cluster(i * 1000, block('a' + i), block('b' + i, 2, 300)));
    const bytes = file(...parts);
    const { read, cues } = inspect();
    read(bytes.subarray(0, bytes.indexOf(parts[1])));
    const seek = bytes.indexOf(parts[2]);
    read(bytes.subarray(seek), seek, 1);
    expect(cues.map(c => c.text)).toEqual(['a0', 'b0', 'a2', 'b2', 'a3', 'b3', 'a4', 'b4']);
  });

  it('confirms a tentative cluster across responses but never before the next timestamp', () => {
    const first = cluster(0, block('first'));
    const jumped = cluster(200, block('jumped'));
    const last = cluster(300, block('last'));
    const bytes = file(first, cluster(100, block('skip')), jumped, last);
    const { read, cues } = inspect();
    read(bytes.subarray(0, bytes.indexOf(first) + first.length));
    read(jumped, bytes.indexOf(jumped));
    expect(cues.map(c => c.text)).toEqual(['first']);
    read(last, bytes.indexOf(last));
    expect(cues.map(c => c.text)).toEqual(['first', 'jumped', 'last']);
  });

  it('keeps the cluster clock when the next Range overlaps a complete block', () => {
    const second = block('second', 2, 500);
    const bytes = file(cluster(1000, block('first'), second));
    const split = bytes.indexOf(second);
    const { read, cues } = inspect();
    read(bytes.subarray(0, split));
    read(bytes.subarray(split - 1), split - 1, 1);
    expect(cues.map(c => [c.text, c.start])).toEqual([['first', 2], ['second', 3]]);
  });

  it('joins reversed ranges inside subtitle text after Tracks have arrived', () => {
    const first = cluster(0, block('first'), block('second'));
    const bytes = file(first, cluster(1000, block('third')));
    const { read, cues } = inspect();
    const start = bytes.indexOf(first);
    const split = bytes.indexOf('second') + 2;
    read(bytes.subarray(0, start));
    read(bytes.subarray(split), split);
    read(bytes.subarray(start, split), start);
    expect(cues.map(c => c.text).sort()).toEqual(['first', 'second', 'third']);
  });

  it('reports dropped samples once per inspection without exposing subtitle text', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { read } = inspect();
      read(buildMkv([video, subtitle], Array.from({ length: 80 }, (_, i) =>
        ({ ...line, time: 100 * i, text: 'private-caption', duration: 80 }))).bytes);
      expect(warn.mock.calls.map(args => args.join(' '))).toEqual([
        '[proxy] event=vod.inspection.degraded container=mkv reason=samples',
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('queues compressed bursts without reusing input from later blocks', async () => {
    const lines = Array.from({ length: 16 }, (_, i) => ({ ...line, time: 100 * i, text: 'line ' + i }));
    const { read, cues } = inspect();
    read(buildMkv([{ ...subtitle, encoding: 'zlib' }], lines).bytes);
    await vi.waitFor(() => expect(cues).toHaveLength(lines.length));
    expect(cues.sort((a, b) => a.offset - b.offset).map(c => c.text)).toEqual(lines.map(c => c.text));
  });

  it('bounds waiting compressed data by bytes and count and drops it on stop', async () => {
    const decoder = new SubtitleDecoder();
    const small = deflateSync('line');
    const large = deflateSync('x'.repeat(15000), { level: 0 });
    const receive = vi.fn();
    const enqueue = (bytes: Buffer, n: number) => {
      for (let i = 0; i < n; i++) decoder.decode(bytes, { kind: 'zlib' }, receive);
    };
    enqueue(small, 80);
    expect(decoder['waiting']).toHaveLength(56);
    decoder.stop();
    enqueue(large, 30);
    expect(decoder['waiting']).toHaveLength(8);
    decoder.stop();
    expect(decoder['waiting']).toHaveLength(0);
    await new Promise(resolve => setImmediate(resolve));
    expect(receive).not.toHaveBeenCalled();
  });

  it.each(['mkv', 'webm'] as const)('continues %s at an overlapping Tracks boundary in either order', mode => {
    const bytes = Buffer.from(buildMkv([video], []).bytes);
    const split = bytes.indexOf(Buffer.from(uint(0x1654ae6b, 4)));
    for (const order of [[0, 1], [1, 0]]) {
      const { read, updates } = inspect(mode);
      for (const part of order) {
        if (part === 0) read(bytes.subarray(0, split));
        else read(bytes.subarray(split - 1), split - 1);
      }
      expect(updates[0]?.info?.videoCodec).toBe('av01');
    }
  });

  it.each(['mkv', 'webm'] as const)('joins an early %s response once it grows past a covering read', mode => {
    const bytes = Buffer.from(buildMkv([video], []).bytes);
    const { reader, read, updates } = inspect(mode);
    const early = reader.response(10);
    early(bytes.subarray(10, 20));
    read(bytes.subarray(0, 25));
    expect(updates).toEqual([]);
    early(bytes.subarray(20));
    early(null);
    expect(updates).toMatchObject([{ info: { videoCodec: 'av01' } }]);
  });

  it.each(['mkv', 'webm'] as const)('skips unread Void payloads before %s Tracks in either order', mode => {
    const sample = Buffer.from(buildMkv([video], []).bytes);
    const tracks = sample.subarray(sample.indexOf(Buffer.from(uint(0x1654ae6b, 4))));
    const header = Buffer.from([0x18, 0x53, 0x80, 0x67, 0xff, 0xec, 0x90]);
    for (const order of [[0, 1], [1, 0]]) {
      const { read, updates } = inspect(mode);
      for (const part of order) {
        if (part === 0) read(header);
        else read(tracks, header.length + 16);
      }
      expect(updates[0]?.info?.videoCodec).toBe('av01');
    }
  });

  it.each([[2, 1], [1, 2]])('joins early header parts %i and %i when the first arrives last', (a, b) => {
    const bytes = Buffer.from(buildMkv([video], []).bytes);
    const split = bytes.indexOf('V_AV1') + 1;
    const starts = [0, split, split + 2, bytes.length];
    const { read, updates } = inspect();
    for (const i of [a, b, 0]) read(bytes.subarray(starts[i], starts[i + 1]), starts[i]);
    expect(updates[0]?.info?.videoCodec).toBe('av01');
  });

  it('continues Tracks when the next response repeats a byte', () => {
    const bytes = file(cluster(100, block('one')));
    const split = bytes.indexOf('UTF8') + 1;
    const { read, cues } = inspect();
    read(bytes.subarray(0, split));
    read(bytes.subarray(split - 1), split - 1, 1);
    expect(cues.map(c => c.text)).toEqual(['one']);
  });

  it.each([0, 2])('continues overlapping reads %i bytes into subtitle text after discovering Tracks', count => {
    const bytes = file(cluster(100, block('one'), block('two')), cluster(200, block('three')));
    const split = bytes.indexOf('two') + count;
    const { read, cues } = inspect();
    read(bytes.subarray(0, split));
    read(bytes.subarray(split - 1), split - 1, 1);
    expect(cues.map(c => c.text)).toEqual(['one', 'two', 'three']);
  });

  it('keeps the playing response alive across four short tail reads', () => {
    const bytes = file(cluster(100, block('one'), block('two')), cluster(200, block('three')));
    const split = bytes.indexOf('two') + 2;
    const { reader, read, cues } = inspect();
    const main = reader.response(0);
    main(bytes.subarray(0, split));
    for (let i = 0; i < 4; i++) read(bytes.subarray(-1), bytes.length - 1);
    main(bytes.subarray(split));
    expect(cues.map(c => c.text)).toEqual(['one', 'two', 'three']);
  });

  it.each([0, 1, 5])('verifies a distant seek with %i bytes before video Cues', lead => {
    const header = file();
    const tracks = header.subarray(5);
    const first = cluster(0, block('first'));
    const gap = cluster(300, block('gap'));
    const last = cluster(500, block('last'));
    const position = tracks.length + first.length + gap.length;
    const seek = (at: number) => el(ID.SeekHead, el(ID.Seek, [
      el(ID.SeekID, uint(ID.Cues, 4)), el(ID.SeekPosition, uint(at, 4)),
    ]));
    const prefix = seek(0).length;
    const index = el(ID.Cues, el(ID.CuePoint, el(ID.CueTrackPositions, [
      el(ID.CueTrack, [1]), el(ID.CueClusterPosition, uint(prefix + position)),
    ])));
    const bytes = Buffer.from(el(ID.Segment, [seek(prefix + position + last.length), tracks, first, gap, last, index], 8));
    const observed = inspect();
    observed.read(bytes.subarray(0, 12 + prefix + tracks.length + first.length));
    const tail = bytes.length - index.length - lead;
    observed.read(bytes.subarray(tail), tail, 2);
    observed.read(last, bytes.length - index.length - last.length, 3);
    expect(observed.cues.map(c => c.text)).toEqual(['first', 'last']);
  });

  it('does not accept a nested Cluster in a video payload after a seek', () => {
    const fake = cluster(20, block('fake'));
    const first = cluster(0, el(ID.SimpleBlock, [[0x81, 0, 0, 0], fake, [1, 2, 3]]));
    const last = cluster(500, block('real'));
    const bytes = file(first, last);
    const { read, cues } = inspect();
    read(bytes.subarray(0, bytes.length - first.length - last.length));
    const offset = bytes.indexOf(fake);
    read(bytes.subarray(offset), offset, 1);
    expect(cues.map(c => c.text)).toEqual(['real']);
  });

  it('discovers metadata and tracks without using Cues, even one byte at a time', () => {
    const { bytes, cuesPosition } = buildMkv([
      video, { number: 3, type: 2, codec: 'A_AAC', language: 'l2' },
      { ...subtitle, forced: true, notDefault: true, name: 'Track 1' },
      { ...subtitle, number: 4, encoding: 'encrypted' },
      { ...subtitle, number: 5, codec: 'S_TEXT/ASS' },
    ], [{ ...line, duration: 700 }, { ...line, time: 5000 }], { noSeek: true });
    const { read, updates, cues } = inspect();
    read(bytes.subarray(0, cuesPosition), 0, 1);
    expect(updates[0]).toMatchObject({
      info: { videoCodec: 'av01', audioCodec: 'mp4a' },
      audioTracks: [{ language: 'l2', isDefault: true }],
      tracks: [{ number: 2, language: 'l1', name: 'Track 1', isDefault: false, isForced: true }],
    });
    expect(cues).toMatchObject([{ start: 1.5, end: 2.2, text: 'Line 1' }, { start: 5, end: 10 }]);
    expect(bytes[cues[0].offset]).toBe(ID.BlockGroup);
    expect(bytes[cues[1].offset]).toBe(ID.SimpleBlock);
  });

  it('reports the WebVTT packet layout with each MKV track and skips encrypted tracks', () => {
    const { read, updates, cues } = inspect();
    const { bytes } = buildMkv([
      video, { ...subtitle, codec: 'S_TEXT/WEBVTT', forced: true },
      { ...subtitle, number: 3, codec: 'D_WEBVTT/SUBTITLES' },
      { ...subtitle, number: 4, codec: 'S_TEXT/WEBVTT', encoding: 'encrypted' },
      { ...subtitle, number: 5, codec: 'D_WEBVTT/METADATA' },
    ], [
      { ...line, duration: 500, text: '<i>Line 1</i>' },
      { ...line, track: 3, duration: 500, text: '\nline:20%\nLine 2' },
    ], { omitCues: true });
    read(bytes, 0, 3);
    expect(updates[0].tracks).toMatchObject([
      { number: 2, webVtt: 'matroska', isForced: true },
      { number: 3, webVtt: 'webm' },
    ]);
    expect(cues).toMatchObject([
      { track: 2, start: 1.5, end: 2, text: '<i>Line 1</i>' },
      { track: 3, start: 1.5, end: 2, text: '\nline:20%\nLine 2' },
    ]);
  });

  it.each(['ASS', 'SSA'])('streams %s styles and packets without Cues or the track-name length limit', codec => {
    const header = '[Script Info]\n;' + 'x'.repeat(600) + '\nPlayResX: 640';
    const text = '4,1,Default,,0,0,0,,{\\i1}Alpha, Bravo';
    const { bytes } = buildMkv([video, {
      ...subtitle, codec: 'S_TEXT/' + codec, codecPrivate: header +
        '\r\n[Project]\r\nTitle: ignored\r\n[V4+ Styles]\r\nFormat: Name, Alignment\r\nStyle: Top,8\r\n[Events]\r\nDialogue: ignored',
    }], [{ ...line, duration: 700, text }], { omitCues: true });
    const { read, updates, cues } = inspect();
    read(bytes, 0, 3);
    expect(updates[0].tracks).toMatchObject([{ number: 2, assHeader: header + '\n[V4+ Styles]\nFormat: Name, Alignment\nStyle: Top,8' }]);
    expect(cues).toMatchObject([{ track: 2, start: 1.5, end: 2.2, text }]);
  });

  it('reports WebM metadata only', () => {
    const { read, updates } = inspect('webm');
    read(buildMkv([video, subtitle], [line]).bytes);
    expect(updates).toEqual([{ info: expect.objectContaining({ videoCodec: 'av01' }) }]);
  });

  it('respects signed offsets, scale and duration, skipping malformed, laced and nested video bytes', () => {
    const group = el(ID.BlockGroup, [
      el(ID.BlockDuration, uint(500)), el(ID.Block, [[0x82, 0xff, 0x9c, 0], str('<x>')]),
    ]);
    const duplicate = el(ID.Block, [[0x82, 0, 0, 0], str('invalid')]);
    const bytes = file(cluster(1000,
      el(ID.SimpleBlock, [[0x81, 0, 0, 0], cluster(555, block('payload'))]),
      el(ID.BlockGroup, [duplicate, duplicate]), block('laced', 2, 0, 2),
      el(ID.SimpleBlock, [0x82, 0, 0, 0, 0xc0, 0x80]), group, block('next', 2, 100)));
    const { cues, read } = inspect();
    read(bytes, 0, 2);
    expect(cues).toMatchObject([{ text: '<x>', start: 1.8, end: 2.8 }, { text: 'next', start: 2.2 }]);
  });

  it('keeps only the current payload when reusing text buffers across split blocks', () => {
    const long = 'a'.repeat(700);
    const { read, cues } = inspect();
    read(buildMkv([subtitle], [
      { ...line, text: long, duration: 500 },
      { ...line, time: 3000, text: 'Ç' },
      { ...line, time: 4500, text: 'x\ufffd', duration: 800 },
    ]).bytes, 0, 7);
    expect(cues.map(c => c.text)).toEqual([long, 'Ç', 'x\ufffd']);
  });

  it('handles stripped prefixes and bounded asynchronous zlib without leaking its encoding', async () => {
    const { read, updates, cues } = inspect();
    read(buildMkv([
      { ...subtitle, encoding: { strip: 'Line ' } },
      { ...subtitle, number: 3, encoding: 'zlib' },
    ], [line, { ...line, track: 3, text: 'x'.repeat(65536) }, { ...line, track: 3, text: 'Ç' }]).bytes, 0, 3);
    expect(updates[0].tracks?.[0]).not.toHaveProperty('encoding');
    await vi.waitFor(() => expect(cues.map(c => c.text)).toEqual(['Line 1', 'Ç']));
    expect(cues.map(c => c.fallback)).toEqual([true, true]);
  });

  it('does not splice across holes or read nested video blocks after a seek', () => {
    const first = cluster(0, block('first'), el(ID.SimpleBlock, [[0x81, 0, 0, 0], cluster(10, block('fake'))]));
    const second = cluster(1000, block('second'));
    const bytes = file(first, second);
    const { read, cues } = inspect();
    const split = bytes.indexOf('first') + 1;
    read(bytes.subarray(0, split));
    read(bytes.subarray(split + 1), split + 1, 1);
    read(bytes.subarray(bytes.length - second.length), bytes.length - second.length);
    expect(cues.map(c => c.text)).toEqual(['second', 'second']);
    expect(cues[0].offset).toBe(cues[1].offset);
  });

  it('continues contiguous partial responses, but drops queued work and later calls on stop', async () => {
    const { reader, cues, read } = inspect();
    const { bytes } = buildMkv([subtitle, { ...subtitle, number: 3, encoding: 'zlib' }], [line, { ...line, track: 3 }]);
    const split = Buffer.from(bytes).indexOf('Line') + 1;
    read(bytes.subarray(0, split));
    read(bytes.subarray(split), split);
    reader.stop();
    read(bytes);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(cues.map(c => c.track)).toEqual([2]);
  });

  it('replays a bounded early Range once the header arrives and clips fallback to the next cue', () => {
    const later = cluster(1000, block('one'), block('two', 2, 400));
    const bytes = file(cluster(0, block('zero')), later);
    const split = bytes.length - later.length;
    const { read, cues } = inspect();
    read(bytes.subarray(split), split, 2);
    expect(cues).toEqual([]);
    read(bytes.subarray(0, split));
    expect(cues.find(c => c.text === 'one')?.end).toBeCloseTo(2.8);
    expect(cues.find(c => c.text === 'two')?.start).toBeCloseTo(2.8);
  });

  it('recovers Tracks split over two responses that arrive in reverse order', () => {
    const bytes = file(cluster(100, block('one')));
    const split = bytes.indexOf('UTF8') + 1;
    const { read, cues } = inspect();
    read(bytes.subarray(split), split);
    read(bytes.subarray(0, split));
    expect(cues.map(c => c.text)).toEqual(['one']);
  });

  it('keeps concurrent reads independent when one starts at the current cursor of another', () => {
    const tail = cluster(510, block('two'));
    const bytes = file(cluster(500, block('one')), tail);
    const split = bytes.length - tail.length;
    const { reader, cues } = inspect();
    const full = reader.response(0);
    full(bytes.subarray(0, split));
    reader.response(split)(bytes.subarray(split, split + 3));
    full(bytes.subarray(split));
    expect(cues.map(c => c.text)).toEqual(['one', 'two']);
  });

  it('rejects false Cluster markers and standalone blocks before a verified boundary', () => {
    const good = cluster(2000, block('line'));
    const junk = el(ID.SimpleBlock, [[0x81, 0, 0, 0], block('fake'), [31, 67, 182, 117, 0, 0]]);
    const bytes = file(cluster(0, junk), good);
    const { read, cues } = inspect();
    const start = bytes.length - good.length - junk.length;
    read(bytes.subarray(0, start - 8));
    read(bytes.subarray(start), start, 1);
    expect(cues.map(c => c.text)).toEqual(['line']);
  });

  it('bounds work and skips large media by declared length', () => {
    const { read, cues } = inspect();
    const large = el(ID.SimpleBlock, [[0x81, 0, 0, 0], new Uint8Array(2 * 1024 * 1024)]);
    read(file(cluster(0, large, block('x'.repeat(20000)), ...Array(500).fill(block('valid')))));
    expect(cues.length).toBeGreaterThan(0);
    expect(cues.length).toBeLessThanOrEqual(64);
    expect(cues[0].text).toBe('valid');
  });

  it('keeps parsing across unknown-sized clusters, but ignores children outside their parent', () => {
    const marker = [31, 67, 182, 117, 255];
    const unknown = Buffer.concat([
      Buffer.from(marker), el(ID.Timecode, [1]), block('one'),
      Buffer.from(marker), el(ID.Timecode, [2]), block('two'),
    ]);
    const { read, cues } = inspect();
    read(file(unknown), 0, 1);
    expect(cues.map(c => c.text)).toEqual(['one', 'two']);
    const broken = file(cluster(1, Uint8Array.from([ID.SimpleBlock, 0x89, 0x82, 0, 0, 0])), str('spill'));
    const malformed = inspect();
    malformed.read(broken);
    expect(malformed.cues).toEqual([]);
  });

  it('does not retain unlimited split headers or reuse evicted response state', () => {
    const bytes = file(cluster(1, block('line')));
    const { reader, cues } = inspect();
    const receivers = Array.from({ length: 8 }, () => reader.response(0));
    const split = bytes.indexOf('line');
    for (const receive of receivers) receive(bytes.subarray(0, split));
    for (const receive of receivers) receive(bytes.subarray(split));
    expect(cues).toHaveLength(4);
  });

  it('reads a fragmented MP4 moov after a skipped mdat or in a separate tail Range', () => {
    function box(type: string, ...children: Buffer[]) {
      const body = Buffer.concat(children);
      return Buffer.concat([Buffer.from(uint(8 + body.length, 4)), Buffer.from(type), body]);
    }
    const hdlr = box('hdlr', Buffer.alloc(8), Buffer.from('vide'));
    const stsd = box('stsd', Buffer.alloc(8), box('avc1', Buffer.alloc(78)));
    const moov = box('moov', box('trak', box('mdia', hdlr, box('minf', box('stbl', stsd)))));
    const mdat = box('mdat', Buffer.alloc(600));
    const { read, updates } = inspect('mp4');
    read(mdat.subarray(0, 30));
    expect(updates).toEqual([]);
    read(Buffer.concat([mdat.subarray(400), moov]), 400, 1);
    expect(updates).toMatchObject([{ info: { videoCodec: 'avc1' } }]);
    const tail = inspect('mp4');
    tail.read(Buffer.concat([mdat.subarray(403), moov]), 403, 3);
    expect(tail.updates).toEqual(updates);
    const reversed = inspect('mp4');
    const split = moov.indexOf('avc1') + 2;
    const splitTail = inspect('mp4');
    splitTail.read(moov.subarray(0, split), mdat.length);
    splitTail.read(moov.subarray(split), mdat.length + split);
    expect(splitTail.updates).toEqual(updates);
    reversed.read(moov.subarray(split), split, 3);
    expect(reversed.updates).toEqual([]);
    reversed.read(moov.subarray(0, split));
    expect(reversed.updates).toEqual(updates);
  });
});
