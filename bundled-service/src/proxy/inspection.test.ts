import { describe, expect, it } from 'vitest';
import { buildMkv, uint } from '../../../src/test/mkv-builder';
import type { InspectionMode, InspectionUpdate } from '../shared/inspection';
import { VodInspector } from './inspection';

const video = { number: 1, type: 1, codec: 'V_AV1' };

function inspect(mode: InspectionMode = 'mkv') {
  const updates: InspectionUpdate[] = [];
  const reader = new VodInspector(mode, update => {
    updates.push(update);
  });
  function read(bytes: Uint8Array, offset = 0, split = bytes.length) {
    const push = reader.response(offset);
    for (let i = 0; i < bytes.length; i += split) push(Buffer.from(bytes.subarray(i, i + split)));
    push(null);
  }
  return { reader, read, updates };
}

describe('VOD response inspection', () => {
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

  it.each(['mkv', 'webm'] as const)('reads split %s headers with an overlapping Range', mode => {
    const bytes = Buffer.from(buildMkv([video], []).bytes);
    const split = bytes.indexOf('V_AV1') + 2;
    const { read, updates } = inspect(mode);
    read(bytes.subarray(0, split), 0, 1);
    expect(updates).toEqual([]);
    read(bytes.subarray(split - 1), split - 1, 1);
    expect(updates).toEqual([{ info: expect.objectContaining({ videoCodec: 'av01' }) }]);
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
