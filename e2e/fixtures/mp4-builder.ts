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

export function styleRecord(from: number, to: number, face: number, size = 24, rgba = 0xffffffff): Buffer {
  return Buffer.concat([words((from << 16) | to), Buffer.from([0, 1, face, size]), words(rgba)]);
}

export function tx3g(text: string, ...styles: Buffer[]): Buffer {
  const body = Buffer.from(text);
  const tail = styles.length ? box('styl', Buffer.from([0, styles.length]), ...styles) : Buffer.alloc(0);
  return Buffer.concat([Buffer.from([body.length >> 8, body.length]), body, tail]);
}

function header(number: number, enabled: boolean, group: number): Buffer {
  return box('tkhd', words(enabled ? 3 : 2, 0, 0, number), Buffer.alloc(16), words(group));
}

function mediaHeader(lang = ''): Buffer {
  let packed = 0;
  for (const letter of lang) packed = (packed << 5) | (letter.charCodeAt(0) - 96);
  return box('mdhd', words(0, 0, 0, 1000, 4000, packed << 16));
}

export function movie(samples: Buffer[], opts: {
  codec?: string; wide?: boolean; tail?: boolean; padding?: number; count?: number; editDuration?: number;
  audioTracks?: number;
  textPadding?: number;
  editsLast?: boolean;
  movieHeaderLast?: boolean;
  audio?: { language: string; enabled?: boolean; extended?: string; trailingAfter?: number }[];
  language?: string;
  displayFlags?: number;
  defaultStyle?: Buffer;
  role?: string;
  group?: number;
  forcedRef?: number;
  trackId?: number;
} = {}) {
  const codec = opts.codec ?? 'tx3g';
  const handler = (type: string) => box('hdlr', words(0, 0), Buffer.from(type), words(0, 0, 0), Buffer.from('Track 1'));
  const description = (type: string, flags?: number, style?: Buffer) =>
    box('stsd', words(0, 1), box(type, words(0, 1),
      ...(flags === undefined && !style ? [] : [words(flags ?? 0), Buffer.alloc(14), style ?? Buffer.alloc(12)])));
  const media = (kind: string, format: string) => box('trak', box('mdia', handler(kind), box('minf',
    box('stbl', description(format), box('free', Buffer.alloc(opts.padding ?? 0))))));
  const video = media('vide', 'avc1');
  const audio = opts.audio?.map((track, i) => {
    const tag = track.extended ? box('elng', words(0), Buffer.from(track.extended + '\0')) : Buffer.alloc(0);
    const table = box('stbl', description('mp4a'), box('free', Buffer.alloc(track.trailingAfter ?? 0)));
    return box('trak', header(i + 2, !!track.enabled, 1), box('mdia', mediaHeader(track.language),
      ...(track.trailingAfter ? [] : [tag]), handler('soun'), box('minf', table), ...(track.trailingAfter ? [tag] : [])));
  }) ?? Array.from({ length: opts.audioTracks ?? 0 }, () => media('soun', 'mp4a'));
  const edits = opts.editDuration
    ? box('edts', box('elst', words(0, 2, 3000, -1, 65536, opts.editDuration, 500, 65536))) : Buffer.alloc(0);
  const movieHeader = box('mvhd', words(0, 0, 0, 1000, 7000));
  const moov = (offset: number) => box('moov', ...(opts.movieHeaderLast ? [] : [movieHeader]), video, ...audio,
    box('trak', header(opts.trackId ?? 7, true, opts.group ?? 0), ...(opts.editsLast ? [] : [edits]), box('mdia',
      mediaHeader(opts.language), handler('subt'), box('minf', box('stbl',
        description(codec, opts.displayFlags, opts.defaultStyle),
        ...(opts.textPadding ? [box('free', Buffer.alloc(opts.textPadding))] : []),
        box('stts', words(0, 2, 1, 1000, 2, 1500)),
        box('stsc', words(0, 2, 1, 2, 1, 2, 1, 1)),
        box('stsz', words(0, 0, opts.count ?? samples.length, ...samples.map(s => s.length))),
        opts.wide ? box('co64', words(0, 2, 1, offset, 1, offset + 4096))
          : box('stco', words(0, 2, offset, offset + 4096)),
      ))), ...(opts.editsLast ? [edits] : []),
      ...(opts.role ? [box('udta', box('kind', words(0), Buffer.from(`urn:mpeg:dash:role:2011\0${opts.role}\0`)))] : []),
      ...(opts.forcedRef ? [box('tref', box('forc', words(opts.forcedRef)))] : [])),
    ...(opts.movieHeaderLast ? [movieHeader] : []));
  const start = opts.tail ? 8 : moov(0).length + 8;
  const meta = moov(start);
  const mdat = box('mdat', samples[0], samples[1], Buffer.alloc(4096 - samples[0].length - samples[1].length), samples[2]);
  return { video, meta, mdat, start: start + (opts.wide ? 4294967296 : 0) };
}
