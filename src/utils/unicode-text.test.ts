import { describe, expect, it } from 'vitest';
import { forEachLetterNumberToken, splitLetterNumberTokens } from './unicode-text';

describe('forEachLetterNumberToken', () => {
  it('finds in joined values the tokens each value splits into', () => {
    const values = ['', 'alpha-1 bravo', 'charlie', '', 'шорка 体育', ' . ', '24', 'x', '...a'];
    let end = 0;
    const ends = values.map(value => (end += value.length));
    const text = values.join('');
    const found: string[][] = values.map(() => []);
    forEachLetterNumberToken(text, ends, (value, at, length) => found[value].push(text.slice(at, at + length)));
    expect(found).toEqual(values.map(splitLetterNumberTokens));
  });
});
