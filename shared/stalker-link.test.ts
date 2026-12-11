import { describe, expect, it } from 'vitest';
import { linkBlanksAddress } from './stalker-link';

const ADDRESS = 'http://portal.example/play/live.php?mac=00:1A:79:00:00:01&stream=1234&extension=ts&play_token=old';

describe('linkBlanksAddress', () => {
  it('flags a link that empties the stream the address named', () => {
    expect(linkBlanksAddress(
      ADDRESS,
      'http://portal.example/play/live.php?mac=00:1A:79:00:00:01&stream=&extension=ts&play_token=new',
    )).toBe(true);
  });

  it('accepts a link with a fresh token and the same stream', () => {
    expect(linkBlanksAddress(
      ADDRESS,
      'http://portal.example/play/live.php?mac=00:1A:79:00:00:01&stream=1234&extension=ts&play_token=new',
    )).toBe(false);
  });

  it('accepts a link that names the stream another way', () => {
    expect(linkBlanksAddress(ADDRESS, 'http://cdn.example/live/1234.ts?play_token=new')).toBe(false);
    expect(linkBlanksAddress(ADDRESS, 'http://cdn.example/live/1234.ts')).toBe(false);
  });

  it('does not flag a parameter the address itself left empty', () => {
    expect(linkBlanksAddress('http://h/p?stream=&x=1', 'http://h/p?stream=&x=1')).toBe(false);
  });

  it('copes with addresses that have no query, a fragment, or a bare parameter', () => {
    expect(linkBlanksAddress('http://h/p', 'http://h/p?stream=')).toBe(false);
    expect(linkBlanksAddress('http://h/p?stream=1#frag', 'http://h/p?stream=#frag')).toBe(true);
    expect(linkBlanksAddress('http://h/p?flag', 'http://h/p?flag')).toBe(false);
    expect(linkBlanksAddress('', '')).toBe(false);
  });
});
