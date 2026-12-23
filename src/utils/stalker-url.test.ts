import { describe, expect, it } from 'vitest';
import { isStalkerChannelUrl, parseStalkerChannelUrl, stalkerChannelUrl } from './stalker-url';

describe('stalker channel addresses', () => {
  it('builds the same address for the same channel every time', () => {
    expect(stalkerChannelUrl('plk3j9x2ab', '1042')).toBe('stalker://plk3j9x2ab/1042');
    expect(stalkerChannelUrl('plk3j9x2ab', '1042')).toBe(stalkerChannelUrl('plk3j9x2ab', '1042'));
  });

  it('reads back the playlist and channel ids', () => {
    expect(parseStalkerChannelUrl('stalker://plk3j9x2ab/1042')).toEqual({ playlistId: 'plk3j9x2ab', channelId: '1042' });
  });

  it('round-trips a channel id with characters that need escaping', () => {
    const id = 'a/b?c#d e%f';
    const url = stalkerChannelUrl('pl1', id);
    expect(url).not.toMatch(/[?# ]/);
    expect(url.slice('stalker://pl1/'.length)).not.toContain('/');
    expect(parseStalkerChannelUrl(url)).toEqual({ playlistId: 'pl1', channelId: id });
  });

  it('refuses anything that is not a Stalker channel address', () => {
    for (const url of [
      'http://host/live/1.ts',
      'stalker://pl1',
      'stalker://pl1/',
      'stalker://pl1/1/extra',
      'stalker://pl1/1?x=1',
      'STALKER://pl1/1',
      '',
    ]) {
      expect(parseStalkerChannelUrl(url), url).toBeNull();
      expect(isStalkerChannelUrl(url), url).toBe(false);
    }
  });

  it('refuses a malformed escape instead of throwing', () => {
    expect(parseStalkerChannelUrl('stalker://pl1/%E0%A4%A')).toBeNull();
  });

  it('recognizes its own addresses', () => {
    expect(isStalkerChannelUrl(stalkerChannelUrl('pl1', '7'))).toBe(true);
  });
});
