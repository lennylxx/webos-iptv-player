import { describe, expect, it } from 'vitest';
import { mediaOptionSourceType } from './webos-media-option';

describe('mediaOptionSourceType', () => {
  it('carries the transport override on a platform-supported MIME', () => {
    const type = mediaOptionSourceType('video/mp4', { mediaTransportType: 'MPEG-DASH' });
    expect(decodeURIComponent(type)).toBe('video/mp4;mediaOption={"mediaTransportType":"MPEG-DASH"}');
  });

  it('round-trips delimiters, quotes, spaces and Unicode in a single MIME parameter', () => {
    const option = {
      mediaTransportType: 'MPEG-DASH',
      option: { drm: { type: 'playready', clientId: 'id 1;"甲" %2F&x=2' } },
    } as const;
    const parts = mediaOptionSourceType('video/mp4', option).split(';');
    expect(parts).toHaveLength(2);
    expect(parts[1]).toMatch(/^mediaOption=[A-Za-z0-9%._~-]+$/);
    const encoded = parts[1].slice('mediaOption='.length);
    expect(JSON.parse(decodeURIComponent(encoded))).toEqual(option);
  });

  it('never emits the DASH manifest MIME, which the platform rejects', () => {
    const type = mediaOptionSourceType('video/mp4', { mediaTransportType: 'MPEG-DASH' });
    expect(type).not.toContain('application/dash+xml');
  });
});
