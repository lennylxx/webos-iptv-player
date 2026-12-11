import { describe, expect, it } from 'vitest';
import { cmdShape } from './stalker-shape';

describe('cmdShape', () => {
  it('keeps the player hint and a localhost template, with the id hidden', () => {
    expect(cmdShape('ffrt http://localhost/ch/1234')).toBe('ffrt http://localhost/ch/N');
    expect(cmdShape('http://localhost:8080/ch/7')).toBe('http://localhost:N/ch/N');
  });

  it('hides the host and every query value, but shows a value left empty', () => {
    expect(cmdShape('ffmpeg http://203.0.113.9/play/live.php?mac=00:1A:79:00:00:01&stream=&extension=ts&play_token=abc'))
      .toBe('ffmpeg http://<host>/play/live.php?mac=*&stream=&extension=ts&play_token=*');
  });

  it('hides the account in a path', () => {
    expect(cmdShape('http://host.example:8080/live/alice/secret/123.ts')).toBe('http://<host>/live/*/*/N.ts');
  });

  it('leaks no part of a link that carries a portal, a MAC, a token, or an account', () => {
    const shape = cmdShape('http://secret-host.example/live/u1/p1/5.ts?token=SECRET&mac=00:1A:79:00:00:01&x');
    for (const secret of ['secret', 'SECRET', '00:1A', 'u1', 'p1', 'example']) {
      expect(shape, secret).not.toContain(secret);
    }
    expect(shape).toBe('http://<host>/live/*/*/N.ts?token=*&mac=*&x');
  });

  it('hides a query name that is not a plain word', () => {
    expect(cmdShape('http://h/live.php?a1b2c3d4=1')).toBe('http://<host>/live.php?*=*');
  });

  it('does not echo text that is not an address', () => {
    expect(cmdShape('not a url')).toBe('<text>');
    expect(cmdShape('auto')).toBe('<text>');
  });

  it('answers empty for nothing', () => {
    expect(cmdShape('')).toBe('');
    expect(cmdShape('   ')).toBe('');
  });

  it('is short enough for a log line', () => {
    expect(cmdShape('http://localhost/ch/1?' + 'a=1&'.repeat(200)).length).toBeLessThanOrEqual(200);
  });
});
