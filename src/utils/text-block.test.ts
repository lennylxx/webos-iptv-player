import { expect, it } from 'vitest';
import { compressText, expandText } from './text-block';

it('round-trips guide and search pages without sharing scratch data', () => {
  const texts = ['', 'a', 'é'.repeat(65537), '𐐀 text'.repeat(4000), '\ufeffch1',
    '\ud800', 'b'.repeat(512 * 1024 + 1), Array.from({ length: 33000 }, (_, n) => String(n)).join(' ')];
  const stored = texts.map(compressText);
  expect(stored[2].length).toBeLessThan(texts[2].length / 5);
  expect(stored.map(expandText)).toEqual(texts);
  expect(() => expandText('other')).toThrow(TypeError);
});
