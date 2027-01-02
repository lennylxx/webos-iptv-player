import { describe, expect, it } from 'vitest';
import { loadedSources, playlistLoadFraction, sourcesSignature } from './playlist';
import type { PlaylistEntry } from '../types';

const SCALE = 1000;

describe('sourcesSignature', () => {
  it('changes with anything about a source but its name', () => {
    const source: PlaylistEntry = {
      id: 'x1', name: 'Alpha', url: 'http://host/a', source: 'xtream', xtream: { username: 'u1', password: 'p1' },
    };
    const signature = sourcesSignature([source]);
    expect(sourcesSignature([{ ...source, name: 'Bravo' }])).toBe(signature);
    for (const change of [
      { id: 'x2' }, { url: 'http://host/b' }, { enabled: false }, { xtream: { username: 'u1', password: 'p2' } },
    ]) expect(sourcesSignature([{ ...source, ...change }])).not.toBe(signature);
  });
});

describe('playlistLoadFraction', () => {
  it('measures a source of known size against its total', () => {
    expect(playlistLoadFraction(
      { sourceNumber: 1, sourceCount: 1, inputBytes: 250, totalBytes: 1000 }, SCALE,
    )).toBe(0.25);
  });

  it('eases a source of unknown or overrun size without reaching the end', () => {
    const unknown = (inputBytes: number, totalBytes?: number) => playlistLoadFraction(
      { sourceNumber: 1, sourceCount: 1, inputBytes, ...(totalBytes ? { totalBytes } : {}) }, SCALE,
    );
    expect(unknown(1000)).toBeCloseTo(1 - Math.exp(-1));
    expect(unknown(1000)).toBeGreaterThan(unknown(500));
    expect(unknown(1e9)).toBe(0.95);
    expect(unknown(1500, 1000)).toBe(unknown(1500));
  });

  it('splits the bar evenly across sources', () => {
    expect(playlistLoadFraction(
      { sourceNumber: 2, sourceCount: 4, inputBytes: 500, totalBytes: 1000 }, SCALE,
    )).toBe(0.375);
  });
});

describe('loadedSources', () => {
  const account = (id: string, enabled = true): PlaylistEntry => ({
    id, name: id, url: 'http://host', source: 'xtream',
    xtream: { username: 'u', password: 'p' }, ...(enabled ? {} : { enabled: false }),
  });
  const list: PlaylistEntry = { id: 'm', name: 'm', url: 'http://host/a', source: 'url' };

  it('keeps every M3U playlist and only the selected account', () => {
    expect(loadedSources([list, account('a1'), account('a2')], 'a2').map(s => s.id))
      .toEqual(['m', 'a2']);
  });

  it('falls back to the first enabled account when the selected one is disabled', () => {
    expect(loadedSources([account('a1'), account('a2', false), account('a3')], 'a2')
      .map(s => s.id)).toEqual(['a1']);
  });
});
