import { describe, expect, it } from 'vitest';
import { nameShape, rankSimilar, SAME_NAME, SimilarityTarget, type NameShape } from './epg-guide-similarity';

function rank(fields: string[][], name: string, limit: number) {
  const shapes: NameShape[][] = fields.map(list => list.map(nameShape));
  return rankSimilar(shapes.length, index => shapes[index], name, limit);
}

describe('SimilarityTarget.score', () => {
  it('sets aside quality tags, country prefixes, punctuation, and number words', () => {
    expect(new SimilarityTarget('Alpha One HD').score(nameShape('alpha 1'))).toBeGreaterThanOrEqual(SAME_NAME);
    expect(new SimilarityTarget('UK: Bravo').score(nameShape('Bravo'))).toBeGreaterThanOrEqual(SAME_NAME);
    expect(new SimilarityTarget('Charlie-News').score(nameShape('charlie news'))).toBeGreaterThanOrEqual(SAME_NAME);
  });

  it('keeps a brand prefix that is not a language or country code', () => {
    const target = new SimilarityTarget('QRZ: News');
    expect(target.score(nameShape('QRZ News'))).toBeGreaterThan(target.score(nameShape('News')));
  });

  it('compares names in other scripts and one-letter names', () => {
    const target = new SimilarityTarget('甲乙台');
    expect(target.score(nameShape('甲乙台 HD'))).toBeGreaterThanOrEqual(SAME_NAME);
    expect(target.score(nameShape('丙丁台'))).toBeLessThan(0.35);
    const letter = new SimilarityTarget('Q');
    expect(letter.score(nameShape('q'))).toBeGreaterThanOrEqual(SAME_NAME);
    expect(letter.score(nameShape('R'))).toBe(0);
  });

  it('scores unrelated names low', () => {
    expect(new SimilarityTarget('Alpha').score(nameShape('Delta Sports'))).toBeLessThan(0.35);
  });
});

describe('rankSimilar', () => {
  it('ranks entries by their most alike field, best first, and drops unlike ones', () => {
    const ranked = rank([
      ['delta.sports', 'Delta Sports'],
      ['alpha.two', 'Alpha 2'],
      ['alpha.one', 'Alpha 1'],
      ['bravo', 'Bravo', 'Alpha One Plus'],
    ], 'Alpha One HD', 10);
    expect(ranked.map(item => item.index)).toEqual([2, 3, 1]);
    expect(ranked[0].score).toBeGreaterThanOrEqual(SAME_NAME);
    expect(rank([['alpha.one', 'Alpha 1'], ['alpha.two', 'Alpha 2']], 'Alpha One', 1)).toHaveLength(1);
  });

  it('finds nothing for a name of only tags', () => {
    expect(rank([['alpha']], 'HD', 5)).toEqual([]);
  });

  it('ranks a large guide quickly', () => {
    const shapes: NameShape[][] = [];
    for (let i = 0; i < 50000; i++) shapes.push([nameShape(`ch${i}.l1`), nameShape(`Channel ${i} Alpha`)]);
    const started = Date.now();
    rankSimilar(shapes.length, index => shapes[index], 'Channel 4242 Alpha HD', 50);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
