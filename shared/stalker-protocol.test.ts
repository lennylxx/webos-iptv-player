import { describe, expect, it } from 'vitest';
import {
  normalizeStalkerMac,
  normalizeStalkerPortalUrl,
  parseStalkerChannels,
  parseStalkerCreateLink,
  parseStalkerEnvelope,
  parseStalkerGenres,
  parseStalkerHandshake,
  parseStalkerShortEpg,
  stalkerApiCandidates,
  stalkerCmdNeedsLink,
  stalkerHeaders,
  stalkerRequestUrl,
  stripStalkerCmdPrefix,
} from './stalker-protocol';

describe('normalizeStalkerMac', () => {
  it('accepts separators and any case', () => {
    expect(normalizeStalkerMac('00:1a:79:00:00:01')).toBe('00:1A:79:00:00:01');
    expect(normalizeStalkerMac('00-1A-79-00-00-01')).toBe('00:1A:79:00:00:01');
    expect(normalizeStalkerMac('001A79000001')).toBe('00:1A:79:00:00:01');
  });
  it('rejects wrong lengths', () => {
    expect(normalizeStalkerMac('00:1A:79')).toBeNull();
    expect(normalizeStalkerMac('')).toBeNull();
  });
});

describe('portal URLs', () => {
  it('normalizes scheme, query and trailing slash', () => {
    expect(normalizeStalkerPortalUrl('portal.example/c/?x=1')).toBe('http://portal.example/c');
  });
  it('derives API candidates from a /c portal page', () => {
    expect(stalkerApiCandidates('http://portal.example/stalker_portal/c/')).toEqual([
      'http://portal.example/stalker_portal/server/load.php',
      'http://portal.example/stalker_portal/portal.php',
    ]);
  });
  it('tries the common paths for a bare host', () => {
    expect(stalkerApiCandidates('http://portal.example')[0]).toBe(
      'http://portal.example/stalker_portal/server/load.php',
    );
  });
  it('keeps an explicit API endpoint', () => {
    expect(stalkerApiCandidates('http://portal.example/portal.php')).toEqual([
      'http://portal.example/portal.php',
    ]);
  });
});

describe('requests', () => {
  it('builds handshake and create_link URLs', () => {
    const api = 'http://portal.example/portal.php';
    expect(stalkerRequestUrl(api, { type: 'stb', action: 'handshake' })).toBe(
      'http://portal.example/portal.php?type=stb&action=handshake&token=&JsHttpRequest=1-xml',
    );
    const link = stalkerRequestUrl(api, { type: 'itv', action: 'create_link', cmd: 'ffmpeg http://localhost/ch/7' });
    expect(link).toContain('cmd=ffmpeg%20http%3A%2F%2Flocalhost%2Fch%2F7');
    expect(link).toContain('JsHttpRequest=1-xml');
  });
  it('puts the MAC in the cookie and the token in Authorization', () => {
    const h = stalkerHeaders('00:1A:79:00:00:01', 'tok');
    expect(h['Cookie']).toContain('mac=00:1A:79:00:00:01');
    expect(h['Authorization']).toBe('Bearer tok');
    expect(stalkerHeaders('00:1A:79:00:00:01')['Authorization']).toBeUndefined();
  });
});

describe('responses', () => {
  it('unwraps the js envelope', () => {
    expect(parseStalkerEnvelope('{"js":{"token":"abc"}}')).toEqual({ token: 'abc' });
    expect(parseStalkerEnvelope('\uFEFF{"js":[]}')).toEqual([]);
    expect(parseStalkerEnvelope('<html>')).toBeNull();
    expect(parseStalkerEnvelope('{"x":1}')).toBeNull();
  });
  it('reads the handshake token', () => {
    expect(parseStalkerHandshake({ token: ' abc ' })).toBe('abc');
    expect(parseStalkerHandshake({})).toBeNull();
    expect(parseStalkerHandshake(null)).toBeNull();
  });
  it('parses genres and skips the All pseudo-genre', () => {
    expect(parseStalkerGenres([{ id: '*', title: 'All' }, { id: '4', title: 'News' }])).toEqual([
      { id: '4', title: 'News' },
    ]);
  });
  it('parses channels from a bare array or a data wrapper', () => {
    const row = { id: 12, name: ' One ', number: '3', cmd: 'ffmpeg http://localhost/ch/12', logo: 'l.png', tv_genre_id: 4, xmltvid: 'one.x', tv_archive: 1, tv_archive_duration: 3 };
    const expected = [{
      id: '12', name: 'One', number: 3, logo: 'l.png', genreId: '4',
      cmd: 'ffmpeg http://localhost/ch/12', epgId: 'one.x', archive: true, archiveDays: 3,
    }];
    expect(parseStalkerChannels([row])).toEqual(expected);
    expect(parseStalkerChannels({ data: [row] })).toEqual(expected);
  });
  it('drops channels without id or cmd', () => {
    expect(parseStalkerChannels([{ id: '1', name: 'x' }, { cmd: 'http://a/b' }])).toEqual([]);
  });
  it('parses short EPG and drops invalid spans', () => {
    expect(parseStalkerShortEpg([
      { name: 'News', descr: 'd', start_timestamp: '100', stop_timestamp: '200' },
      { name: 'Bad', start_timestamp: '300', stop_timestamp: '300' },
    ])).toEqual([{ title: 'News', description: 'd', start: 100, stop: 200 }]);
  });
});

describe('cmd handling', () => {
  it('strips the player hint prefix', () => {
    expect(stripStalkerCmdPrefix('ffmpeg http://h/live/1.ts')).toBe('http://h/live/1.ts');
    expect(stripStalkerCmdPrefix('http://h/live/1.ts')).toBe('http://h/live/1.ts');
    expect(stripStalkerCmdPrefix('rtsp://h/x')).toBe('');
  });
  it('flags placeholder cmds that need create_link', () => {
    expect(stalkerCmdNeedsLink('ffmpeg http://localhost/ch/12')).toBe(true);
    expect(stalkerCmdNeedsLink('ffmpeg http://stream.example/ch/12')).toBe(true);
    expect(stalkerCmdNeedsLink('ffmpeg http://stream.example/live/abc.m3u8')).toBe(false);
    expect(stalkerCmdNeedsLink('')).toBe(true);
  });
  it('reads the playable URL from create_link', () => {
    expect(parseStalkerCreateLink({ cmd: 'ffmpeg http://stream.example/live/abc.m3u8?token=t' })).toBe(
      'http://stream.example/live/abc.m3u8?token=t',
    );
    expect(parseStalkerCreateLink({ cmd: '' })).toBeNull();
    expect(parseStalkerCreateLink(undefined)).toBeNull();
  });
});
