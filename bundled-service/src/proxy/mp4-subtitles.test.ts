import { describe, expect, it } from 'vitest';
import type { InspectionCue, InspectionUpdate } from '../shared/inspection';
import { VodInspector } from './inspection';

function words(...values: number[]): Buffer {
  const bytes = Buffer.alloc(4 * values.length);
  values.forEach((value, i) => bytes.writeUInt32BE(value >>> 0, i * 4));
  return bytes;
}

function box(type: string, ...children: Buffer[]): Buffer {
  const body = Buffer.concat(children);
  return Buffer.concat([words(body.length + 8), Buffer.from(type), body]);
}

function tx3g(text: string): Buffer {
  const body = Buffer.from(text);
  return Buffer.concat([Buffer.from([0, body.length]), body]);
}

function movie(samples: Buffer[], opts: {
  codec?: string; wide?: boolean; tail?: boolean; padding?: number; count?: number; editDuration?: number;
  audioTracks?: number;
  textPadding?: number;
} = {}) {
  const codec = opts.codec ?? 'tx3g';
  const handler = (type: string) => box('hdlr', words(0, 0), Buffer.from(type), words(0, 0, 0), Buffer.from('Track 1'));
  const description = (type: string) => box('stsd', words(0, 1), box(type, words(0, 1)));
  const media = (kind: string, format: string) => box('trak', box('mdia', handler(kind), box('minf',
    box('stbl', description(format), box('free', Buffer.alloc(opts.padding ?? 0))))));
  const video = media('vide', 'avc1');
  const audio = Array.from({ length: opts.audioTracks ?? 0 }, () => media('soun', 'mp4a'));
  const edits = opts.editDuration
    ? box('edts', box('elst', words(0, 2, 3000, -1, 65536, opts.editDuration, 500, 65536))) : Buffer.alloc(0);
  const moov = (offset: number) => box('moov', box('mvhd', words(0, 0, 0, 1000, 7000)), video, ...audio,
    box('trak', box('tkhd', words(0, 0, 0, 7)), edits, box('mdia',
      box('mdhd', words(0, 0, 0, 1000, 4000, 0)), handler('subt'), box('minf', box('stbl',
        description(codec),
        ...(opts.textPadding ? [box('free', Buffer.alloc(opts.textPadding))] : []),
        box('stts', words(0, 2, 1, 1000, 2, 1500)),
        box('stsc', words(0, 2, 1, 2, 1, 2, 1, 1)),
        box('stsz', words(0, 0, opts.count ?? samples.length, ...samples.map(s => s.length))),
        opts.wide ? box('co64', words(0, 2, 1, offset, 1, offset + 4096))
          : box('stco', words(0, 2, offset, offset + 4096)),
      )))));
  const start = opts.tail ? 8 : moov(0).length + 8;
  const meta = moov(start);
  const mdat = box('mdat', samples[0], samples[1], Buffer.alloc(4096 - samples[0].length - samples[1].length), samples[2]);
  return { video, meta, mdat, start: start + (opts.wide ? 4294967296 : 0) };
}

function inspect() {
  const cues: InspectionCue[] = [];
  const headers: InspectionUpdate[] = [];
  const inspector = new VodInspector('mp4', update => {
    if (update.cues) cues.push(...update.cues);
    else headers.push(update);
  });
  const read = (bytes: Buffer, offset = 0) => {
    const push = inspector.response(offset);
    push(bytes);
    push(null);
  };
  return { inspector, read, cues, headers };
}

describe('MP4 subtitle inspection', () => {
  it.each([false, true])('skips large audio tables before subtitles (yield between chunks: %s)', async yieldTurn => {
    const { meta, mdat } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')], { padding: 270000, audioTracks: 3 });
    const { inspector, headers, cues } = inspect();
    const push = inspector.response(0);
    const bytes = Buffer.concat([meta, mdat]);
    for (let i = 0; i < bytes.length; i += 65536) {
      push(bytes.subarray(i, i + 65536));
      if (yieldTurn) await new Promise(resolve => setImmediate(resolve));
    }
    push(null);
    expect(headers).toMatchObject([{ info: { videoCodec: 'avc1', audioCodec: 'mp4a' }, tracks: [{ number: 7 }] }]);
    expect(cues.map(cue => cue.text)).toEqual(['Alpha', 'Bravo']);
  });

  it('keeps recognized video info when unrecognized track headers exhaust the turn budget', () => {
    const { video } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')]);
    const unknown = box('trak', box('free', Buffer.alloc(270000)));
    const { read, headers } = inspect();
    read(box('moov', video, unknown, unknown, unknown, unknown));
    expect(headers[0]?.info?.videoCodec).toBe('avc1');
  });

  it('expands a split subtitle table beyond the initial track prefix', () => {
    const { meta, mdat } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')], { textPadding: 20000 });
    const { read, cues } = inspect();
    read(meta.subarray(0, 12000));
    read(Buffer.concat([meta.subarray(12000), mdat]), 12000);
    expect(cues.map(cue => cue.text)).toEqual(['Alpha', 'Bravo']);
  });

  it('skips large video tables, maps chunk runs and edit offsets, and skips blank samples', () => {
    const { meta, mdat, start } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')], { padding: 300000, editDuration: 3000 });
    const { inspector, cues, headers } = inspect();
    const bytes = Buffer.concat([meta, mdat]);
    const push = inspector.response(0);
    for (let i = 0; i < bytes.length; i += 4096) push(bytes.subarray(i, i + 4096));
    push(null);
    expect(headers).toMatchObject([{ info: { videoCodec: 'avc1' }, tracks: [{ number: 7, mp4Codec: 'tx3g', name: 'Track 1' }] }]);
    expect(cues).toEqual([
      { track: 7, offset: start, start: 3, end: 3.5, text: 'Alpha' },
      { track: 7, offset: start + 4096, start: 5, end: 6, text: 'Bravo' },
    ]);
  });

  it('drops samples outside the media edit instead of extending into the lead-in or past the end', () => {
    const { meta, mdat } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')], { editDuration: 1000 });
    const { read, cues } = inspect();
    read(Buffer.concat([meta, mdat]));
    expect(cues).toMatchObject([{ start: 3, end: 3.5, text: 'Alpha' }]);
  });

  it.each([295000, 305000])('continues inside a skipped video table when a range resumes at %i', offset => {
    const { meta, mdat } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')], { padding: 400000 });
    const { read, cues, headers } = inspect();
    read(meta.subarray(0, 300000));
    read(Buffer.concat([meta.subarray(offset), mdat]), offset);
    expect(headers[0]?.info?.videoCodec).toBe('avc1');
    expect(cues.map(cue => cue.text)).toEqual(['Alpha', 'Bravo']);
  });

  it('drains dense samples from both tracks in bounded turns without retaining video buffers', async () => {
    const { read, cues } = inspect();
    const { video } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')]);
    const track = (id: number, offset: number) => box('trak', box('tkhd', words(0, 0, 0, id)), box('mdia',
      box('mdhd', words(0, 0, 0, 1000, 70000, 0)), box('hdlr', words(0, 0), Buffer.from('text')),
      box('minf', box('stbl', box('stsd', words(0, 1), box('tx3g', words(0, 1))),
        box('stts', words(0, 1, 70, 1000)), box('stsc', words(0, 1, 1, 70, 1)),
        box('stsz', words(0, 3, 70)), box('stco', words(0, 1, offset))))));
    read(box('moov', video, track(2, 1000), track(3, 1210)));
    const bytes = Buffer.concat(Array.from({ length: 140 }, (_, i) => i === 1 ? Buffer.alloc(3) : tx3g('A')));
    read(bytes, 1000);
    bytes.fill(0);
    expect(cues.length).toBeLessThanOrEqual(64);
    await new Promise(resolve => setImmediate(resolve));
    expect(cues.length).toBeLessThanOrEqual(128);
    await new Promise(resolve => setImmediate(resolve));
    expect(cues.filter(c => c.track === 2)).toHaveLength(69);
    expect(cues.filter(c => c.track === 3)).toHaveLength(70);
  });

  it('reassembles overlapping reversed ranges above 4 GiB and decodes UTF-16 with a style trailer', () => {
    const data = Buffer.from([0, 6, 254, 255, 0, 65, 0, 66, 0, 0, 0, 8, 115, 116, 121, 108]);
    const { meta, start } = movie([data, tx3g(''), tx3g('Bravo')], { wide: true });
    const { read, cues } = inspect();
    read(meta);
    read(data.subarray(5), start + 5);
    expect(cues).toEqual([]);
    read(data.subarray(0, 7), start);
    expect(cues).toMatchObject([{ offset: start, text: 'AB' }]);
  });

  it('recovers a prefix on tail discovery and extracts only wvtt payloads, not identifiers or empty boxes', () => {
    const payload = (s: string) => box('vttc', box('iden', Buffer.from('id')), box('payl', Buffer.from(s)));
    const data = Buffer.concat([payload('<i>Alpha</i>'), payload('Bravo')]);
    const { meta, mdat } = movie([data, box('vtte'), payload('Charlie')], { codec: 'wvtt', tail: true });
    const { read, cues } = inspect();
    read(mdat);
    expect(cues).toEqual([]);
    read(meta, mdat.length);
    expect(cues.map(c => c.text)).toEqual(['<i>Alpha</i>\nBravo', 'Charlie']);
  });

  it.each([{ count: 0xffffffff }, { codec: 'encs' }])('retains video info without exposing an invalid text index %j', opts => {
    const { meta, mdat } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')], opts);
    const { read, headers, cues } = inspect();
    read(Buffer.concat([meta, mdat]));
    expect(headers).toMatchObject([{ info: { videoCodec: 'avc1' }, tracks: [] }]);
    expect(cues).toEqual([]);
  });
});
