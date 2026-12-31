import { describe, expect, it } from 'vitest';
import type { InspectionCue, InspectionUpdate } from '../shared/inspection';
import { VodInspector } from './inspection';
import { words, box, tx3g, movie, styleRecord } from '../../../e2e/fixtures/mp4-builder';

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
  it.each([9000, 400000])('reads an extended language after a %i-byte audio table', padding => {
    const { meta } = movie([tx3g('A'), tx3g(''), tx3g('B')], {
      audio: [{ language: 'qaa', extended: 'qaa-AA', trailingAfter: padding }],
    });
    const { headers, read } = inspect();
    const split = meta.indexOf('elng') + 2;
    read(meta.subarray(0, split));
    read(meta.subarray(split), split);
    expect(headers[0].audioTracks).toEqual([{ language: 'qaa-AA', isDefault: false }]);
  });

  it.each([
    ['tx3g', 0, '', false],
    ['tx3g', 0x40000000, '', false],
    ['tx3g', 0xc0000020, '', true],
    ['wvtt', 0xc0000000, '', false],
    ['wvtt', 0, 'forced-subtitle', true],
    ['tx3g', 0, 'forced-subtitle-extra', false],
  ] as const)('reads audio languages and whole-track flags for %s %i %s', (codec, displayFlags, role, forced) => {
    const { meta } = movie([tx3g('A'), tx3g(''), tx3g('B')], {
      codec, displayFlags, role, language: 'qab', textPadding: 9000,
      audio: [{ language: 'qaa', extended: 'qaa-AA' }, { language: 'qab', enabled: true }],
    });
    const { read, headers } = inspect();
    read(meta);
    expect(headers).toMatchObject([{
      tracks: [{ language: 'qab', isForced: forced }],
      audioTracks: [{ language: 'qaa-AA', isDefault: false }, { language: 'qab', isDefault: true }],
    }]);
  });

  it.each([[2, 'qaa', true, 'tx3g'], [3, 'qaa', false, 'tx3g'], [2, 'qab', false, 'tx3g'],
    [2, 'qaa', true, 'stpp'], [3, 'qaa', false, 'stpp'], [2, 'qab', false, 'stpp']] as const)(
    'only marks the matching forc target (group %i, language %s, forced %s, source %s)', (group, language, forced, codec) => {
      const lines = [tx3g('A'), tx3g(''), tx3g('B')];
      const source = movie(lines, { group: 2, language: 'qaa', forcedRef: 8, codec });
      const target = movie(lines, { group, language, trackId: 8 });
      const text = (meta: Buffer) => meta.subarray(meta.lastIndexOf('trak') - 4);
      const { read, headers } = inspect();
      read(box('moov', source.video, text(target.meta), text(source.meta)));
      expect(headers[0].tracks).toMatchObject([{ number: 8, isForced: forced },
        ...(codec === 'tx3g' ? [{ number: 7, isForced: false }] : [])]);
    });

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

  it('retains tx3g defaults and range overrides when a sample spans requests', () => {
    const packet = tx3g('Alpha & Bravo', styleRecord(0, 5, 3, 36, 0xff0000ff));
    const { meta, start } = movie([packet, tx3g(''), tx3g('B')], { defaultStyle: styleRecord(0, 0, 4) });
    const { headers, read, cues } = inspect();
    read(meta);
    read(packet.subarray(0, 18), start);
    read(packet.subarray(18), start + 18);
    expect(headers[0].tracks?.[0].tx3gStyle).toEqual({ face: 4, size: 24, rgba: 0xffffffff });
    expect(cues[0]).toMatchObject({ text: 'Alpha & Bravo', styles: [{ from: 0, to: 5, face: 3, size: 36, rgba: 0xff0000ff }] });
  });

  it('recovers simultaneous wvtt cues with independent settings, ignoring identifiers and empty boxes', () => {
    const payload = (s: string, settings = '') => box('vttc', box('iden', Buffer.from('id')),
      box('sttg', Buffer.from(settings)), box('payl', Buffer.from(s)));
    const data = Buffer.concat([payload('<i>Alpha</i>', 'line:10%'), payload('Bravo', 'position:80%')]);
    const { meta, mdat } = movie([data, box('vtte'), payload('Charlie')], { codec: 'wvtt', tail: true });
    const { read, cues } = inspect();
    read(mdat);
    expect(cues).toEqual([]);
    read(meta, mdat.length);
    expect(cues.map(c => [c.text, c.sttg])).toEqual([
      ['<i>Alpha</i>', 'line:10%'], ['Bravo', 'position:80%'], ['Charlie', undefined],
    ]);
    expect(cues[0].offset).not.toBe(cues[1].offset);
  });

  it.each([{ count: 0xffffffff }, { codec: 'encs' }])('retains video info without exposing an invalid text index %j', opts => {
    const { meta, mdat } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')], opts);
    const { read, headers, cues } = inspect();
    read(Buffer.concat([meta, mdat]));
    expect(headers).toMatchObject([{ info: { videoCodec: 'avc1' }, tracks: [] }]);
    expect(cues).toEqual([]);
  });
});
