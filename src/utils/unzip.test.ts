import { describe, it, expect } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { MAX_BODY_BYTES } from './fetch-helper';
import { firstSubtitleFromZip, firstSubtitleBytesFromZip } from './unzip';

describe('firstSubtitleFromZip', () => {
  it('returns the first subtitle entry decoded as text', async () => {
    const zip = zipSync({
      'readme.txt': strToU8('ignore me'),
      'movie.srt': strToU8('1\n00:00:01,000 --> 00:00:02,000\nhello\n'),
    });
    const out = await firstSubtitleFromZip(zip);
    expect(out?.name).toBe('movie.srt');
    expect(out?.text).toContain('hello');
  });

  it('returns null when the zip has no subtitle file', async () => {
    expect(await firstSubtitleFromZip(zipSync({ 'a.txt': strToU8('x') }))).toBeNull();
  });

  it('returns null on invalid zip bytes', async () => {
    expect(await firstSubtitleFromZip(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});

describe('firstSubtitleBytesFromZip', () => {
  it('returns the first subtitle entry as raw bytes', async () => {
    const zip = zipSync({ 'note.txt': strToU8('x'), 'movie.srt': strToU8('hi') });
    const out = await firstSubtitleBytesFromZip(zip);
    expect(out?.name).toBe('movie.srt');
    expect(Array.from(out!.bytes)).toEqual(Array.from(strToU8('hi')));
  });

  it('returns null when there is no subtitle entry', async () => {
    expect(await firstSubtitleBytesFromZip(zipSync({ 'a.txt': strToU8('x') }))).toBeNull();
  });
});

describe.each([
  ['firstSubtitleFromZip', firstSubtitleFromZip],
  ['firstSubtitleBytesFromZip', firstSubtitleBytesFromZip],
])('%s with more than a TV can unpack', (_name, firstSubtitle) => {
  it('skips a file too large to be a subtitle', async () => {
    const zip = zipSync({ 'a.srt': new Uint8Array(MAX_BODY_BYTES + 1), 'b.vtt': strToU8('WEBVTT') });
    expect((await firstSubtitle(zip))?.name).toBe('b.vtt');
  });

  it('unpacks an ASS file of that size, which can hold fonts', async () => {
    const zip = zipSync({ 'a.ass': new Uint8Array(MAX_BODY_BYTES + 1), 'b.vtt': strToU8('WEBVTT') });
    expect((await firstSubtitle(zip))?.name).toBe('a.ass');
  });

  it('leaves what follows the first subtitle packed', async () => {
    const zip = zipSync({ 'a.srt': strToU8('hello'), 'b.srt': strToU8('x'.repeat(1000)) });
    // Damage to a file fails only once that file is unpacked.
    const data = Buffer.from(zip).lastIndexOf('PK\x03\x04') + 30 + 'b.srt'.length;
    zip.fill(0xff, data, data + 5);
    expect((await firstSubtitle(zip))?.name).toBe('a.srt');
  });
});
