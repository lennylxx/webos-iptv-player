// Synthetic files shared by the proxy, direct reader and playback tests.
export function words(...values: number[]): Buffer {
  const bytes = Buffer.alloc(4 * values.length);
  values.forEach((value, i) => bytes.writeUInt32BE(value >>> 0, i * 4));
  return bytes;
}

export function box(type: string, ...children: Buffer[]): Buffer {
  const body = Buffer.concat(children);
  return Buffer.concat([words(body.length + 8), Buffer.from(type), body]);
}

export function tx3g(text: string): Buffer {
  const body = Buffer.from(text);
  return Buffer.concat([Buffer.from([0, body.length]), body]);
}

export function movie(samples: Buffer[], opts: {
  codec?: string; wide?: boolean; tail?: boolean; padding?: number; count?: number; editDuration?: number;
  audioTracks?: number;
  textPadding?: number;
  editsLast?: boolean;
  movieHeaderLast?: boolean;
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
  const movieHeader = box('mvhd', words(0, 0, 0, 1000, 7000));
  const moov = (offset: number) => box('moov', ...(opts.movieHeaderLast ? [] : [movieHeader]), video, ...audio,
    box('trak', box('tkhd', words(0, 0, 0, 7)), ...(opts.editsLast ? [] : [edits]), box('mdia',
      box('mdhd', words(0, 0, 0, 1000, 4000, 0)), handler('subt'), box('minf', box('stbl',
        description(codec),
        ...(opts.textPadding ? [box('free', Buffer.alloc(opts.textPadding))] : []),
        box('stts', words(0, 2, 1, 1000, 2, 1500)),
        box('stsc', words(0, 2, 1, 2, 1, 2, 1, 1)),
        box('stsz', words(0, 0, opts.count ?? samples.length, ...samples.map(s => s.length))),
        opts.wide ? box('co64', words(0, 2, 1, offset, 1, offset + 4096))
          : box('stco', words(0, 2, offset, offset + 4096)),
      ))), ...(opts.editsLast ? [edits] : [])), ...(opts.movieHeaderLast ? [movieHeader] : []));
  const start = opts.tail ? 8 : moov(0).length + 8;
  const meta = moov(start);
  const mdat = box('mdat', samples[0], samples[1], Buffer.alloc(4096 - samples[0].length - samples[1].length), samples[2]);
  return { video, meta, mdat, start: start + (opts.wide ? 4294967296 : 0) };
}
