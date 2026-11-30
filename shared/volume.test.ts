import { describe, expect, it } from 'vitest';
import { parseVolume } from './volume';

describe('parseVolume', () => {
  it('reads the flat and the nested reply shapes', () => {
    expect(parseVolume({ returnValue: true, volume: 9, muted: false }))
      .toEqual({ available: true, volume: 9, muted: false });
    expect(parseVolume({ returnValue: true, volumeStatus: { volume: 12, muteStatus: true } }))
      .toEqual({ available: true, volume: 12, muted: true });
  });

  it('reports a refused or empty reply as unavailable', () => {
    expect(parseVolume({ returnValue: false, errorText: 'denied' }).available).toBe(false);
    expect(parseVolume({ returnValue: true }).available).toBe(false);
  });
});
