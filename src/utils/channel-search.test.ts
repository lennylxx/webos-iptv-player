// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import type { Channel } from '../types';
import { isLetterOrNumber, stripCombiningDiacritics } from './unicode-text';
import {
  expandedQueries,
  hasMultilingualSynonyms,
  preparedHaveScript,
  rankExpanded,
  foldSearchText,
  prepareSearchItems,
  prepareNameSearchItems,
  queryVariants,
  rankByName,
  rankChannels,
  rankByFields,
  rankPrepared,
  rankPreparedNamesTopK,
  rankPackedNamesTopK,
  rankPreparedTopK,
  type PreparedNameSearchIndex,
  type PreparedSearchItem,
} from './channel-search';

function ch(name: string, id = name): Channel {
  return { id, name, logo: '', group: '', url: '', extras: null,
    playlistIds: [], catchup: '', catchupSource: '', catchupDays: 0 };
}
const names = (cs: Channel[]) => cs.map(c => c.name);

describe('rankByName', () => {
  it('returns [] for a blank/whitespace query', () => {
    expect(rankByName([ch('Alpha')], '   ')).toEqual([]);
  });

  it('matches case-insensitively', () => {
    expect(names(rankByName([ch('Alpha')], 'ALPHA'))).toEqual(['Alpha']);
  });

  it('excludes non-matching channels (result set == substring set)', () => {
    expect(names(rankByName([ch('Alpha'), ch('Bravo')], 'alp'))).toEqual(['Alpha']);
  });

  it('orders exact > prefix > word-start > mid-word', () => {
    const cs = [ch('XAlpha'), ch('HD Alpha'), ch('Alpha HD'), ch('Alpha')];
    expect(names(rankByName(cs, 'alpha'))).toEqual(['Alpha', 'Alpha HD', 'HD Alpha', 'XAlpha']);
  });

  it('treats Unicode punctuation as a word boundary', () => {
    const cs = [ch('AlphaNews'), ch('Alpha—News')];
    expect(names(rankByName(cs, 'news'))).toEqual(['Alpha—News', 'AlphaNews']);
  });

  it.each([
    ['Turkish ı', 'Kırmızı 1', 'kirmizi 1'],
    ['Turkish ı against its capital', 'Işık', 'IŞIK'],
    ['Turkish İ', 'İki', 'iki'],
    ['Polish ł', 'Złoty 1', 'zloty 1'],
    ['Polish Ł', 'ŁĄKA', 'laka'],
    ['ł and ı beside Arabic', 'Złoty ışık قناة', 'zloty isik قناه'],
  ])('matches letters NFD leaves whole both ways: %s', (_case, stored, typed) => {
    expect(names(rankByName([ch(stored)], typed))).toEqual([stored]);
    expect(names(rankByName([ch(typed)], stored))).toEqual([typed]);
  });

  it.each([
    ['hamza on alef', 'أخبار', 'اخبار'],
    ['hamza below alef', 'إسلام', 'اسلام'],
    ['madda', 'قرآن', 'قران'],
    ['hamza on waw', 'مؤمن', 'مومن'],
    ['hamza on yeh', 'رئيس', 'رييس'],
    ['teh marbuta', 'قناة', 'قناه'],
    ['alef maksura', 'مصطفى', 'مصطفي'],
    ['Persian kaf', 'کتب', 'كتب'],
    ['Persian yeh', 'فارسی', 'فارسي'],
    ['tashkeel', 'كِتَاب', 'كتاب'],
    ['tatweel', 'كتـــاب', 'كتاب'],
    ['presentation forms', 'ﺍﺣﻤﺪ', 'احمد'],
    ['Persian heh with yeh', 'خانۀ', 'خانه'],
    ['decomposed Persian heh with yeh', 'خان\u06D5\u0654', 'خانه'],
    ['isolated tashkeel form', 'كﹶتب', 'كتب'],
    ['extended Quranic mark', 'ك\u08F0تاب', 'كتاب'],
    ['lam-alef ligature', 'ﻻعب', 'لاعب'],
    ['Allah ligature', 'ﷲ', 'الله'],
    ['standalone hamza mark', 'ا\u0654خبار', 'اخبار'],
  ])('matches Arabic spelling variants both ways: %s', (_case, stored, typed) => {
    expect(names(rankByName([ch(stored)], typed))).toEqual([stored]);
    expect(names(rankByName([ch(typed)], stored))).toEqual([typed]);
  });

  it('folds basic Arabic in one pass exactly as the NFD path does', () => {
    // A Latin accent sends the same text down the NFD path; pairs cover a
    // rule that looks at the next character.
    const mismatches: string[] = [];
    for (let first = 0x600; first <= 0x6FF; first++) {
      for (let second = 0x600; second <= 0x6FF; second++) {
        const text = String.fromCharCode(first, second);
        if (foldSearchText(`${text}é`) !== `${foldSearchText(text)}e`) {
          mismatches.push(`${first.toString(16)} ${second.toString(16)}`);
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('keeps a standalone hamza distinct from alef', () => {
    expect(rankByName([ch('سماء')], 'سماا')).toEqual([]);
  });

  it('breaks ties by earlier match position', () => {
    const cs = [ch('XXAlpha'), ch('XAlpha')]; // both mid-word; pos 2 vs pos 1
    expect(names(rankByName(cs, 'alpha'))).toEqual(['XAlpha', 'XXAlpha']);
  });

  describe('Chrome 53 Unicode fallback', () => {
    it('keeps Unicode punctuation as a search boundary', async () => {
      const NativeRegExp = RegExp;
      const LegacyRegExp = function (pattern: string | RegExp, flags?: string): RegExp {
        if (typeof pattern === 'string' && pattern.includes('\\p{')) {
          throw new SyntaxError('Unsupported Unicode property escape');
        }
        return new NativeRegExp(pattern, flags);
      } as RegExpConstructor;

      vi.stubGlobal('RegExp', LegacyRegExp);
      vi.resetModules();
      try {
        const { rankByName: fallbackRankByName } = await import('./channel-search');
        const channels = [ch('AlphaNews'), ch('Alpha—News')];
        expect(names(fallbackRankByName(channels, 'news')))
          .toEqual(['Alpha—News', 'AlphaNews']);
      } finally {
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    });
  });

  it('breaks remaining ties by shorter name', () => {
    const cs = [ch('Alpha International'), ch('Alpha HD')]; // both prefix, pos 0
    expect(names(rankByName(cs, 'alpha'))).toEqual(['Alpha HD', 'Alpha International']);
  });

  it('breaks full ties by original order on legacy Chromium unstable sort', () => {
    const cs = [ch('Alpha', 'a'), ch('Alpha', 'b'), ch('Alpha', 'c')];
    expect(rankByName(cs, 'alpha').map(c => c.id)).toEqual(['a', 'b', 'c']);
  });

  it('treats the query as one whole substring', () => {
    const cs = [ch('X a b Y'), ch('b a')];
    expect(names(rankByName(cs, 'a b'))).toEqual(['X a b Y']);
  });

  it('ranks any object with a name field (generic over the item type)', () => {
    const items = [{ streamId: '1', name: 'XAlpha' }, { streamId: '2', name: 'Alpha' }];
    expect(rankByName(items, 'alpha').map(i => i.streamId)).toEqual(['2', '1']); // prefix before mid-word
  });

  it('keeps match position ahead of a large name-length difference in Top-K', () => {
    const items = [
      { name: 'xxxxAlpha with an unusually long suffix' },
      { name: 'xxxxxAlpha' },
    ];
    const prepared = prepareNameSearchItems(items);
    expect(rankPreparedNamesTopK(prepared, 'alpha', 1).items).toEqual([items[0]]);
  });

  it('ignores matches across empty and adjacent titles without skipping the next title', () => {
    const index = { text: 'aaaaa', ends: new Uint32Array([1, 1, 3, 5]) };
    expect(rankPackedNamesTopK(index, 'aa', 2).items).toEqual([2, 3]);
    expect(rankPackedNamesTopK(index, 'aaa', 2).items).toEqual([]);
  });

});

describe('rankChannels', () => {
  it('matches channel groups through genre synonyms and ignores conversational filler', () => {
    const channels = [ch('Alpha'), ch('Bravo')];
    channels[0].group = 'Sports';
    channels[1].group = 'Kids';
    expect(names(rankChannels(channels, 'show me footy channels'))).toEqual(['Alpha']);
    expect(names(rankChannels(channels, 'cartoons'))).toEqual(['Bravo']);
  });

  it('matches genre words across the UI languages once the query settles, accents folded', () => {
    const channels = [ch('Alpha'), ch('Bravo'), ch('Charlie'), ch('Delta')];
    channels[0].group = 'Fútbol';
    channels[1].group = 'Мультфильмы';
    channels[2].group = '纪录片';
    channels[3].group = 'Nachrichten';
    const prepared = prepareSearchItems(channels, item => [item.name, item.group]);
    const settled = (query: string) => names(rankPreparedTopK(prepared, query, 10, 10, true).items);
    expect(settled('football')).toEqual(['Alpha']);
    expect(settled('futebol')).toEqual(['Alpha']);
    expect(settled('kids')).toEqual(['Bravo']);
    expect(settled('documentary')).toEqual(['Charlie']);
    expect(settled('новини')).toEqual(['Delta']);
    // While typing, only the English words are tried.
    expect(names(rankChannels(channels, 'football'))).toEqual([]);
    expect(hasMultilingualSynonyms('show me kids channels')).toBe(true);
    expect(hasMultilingualSynonyms('alpha')).toBe(false);
  });

  it('tolerates a one-character typo and adjacent transposition', () => {
    expect(names(rankChannels([ch('Alpha'), ch('Bravo')], 'alhpa'))).toEqual(['Alpha']);
    expect(names(rankChannels([ch('Alpha'), ch('Bravo')], 'brvo'))).toEqual(['Bravo']);
  });

  it('matches multiple query words without requiring an exact phrase', () => {
    expect(names(rankChannels([ch('Alpha News HD'), ch('News Bravo')], 'news alpha'))).toEqual(['Alpha News HD']);
  });
});

describe('rankByFields', () => {
  it('keeps distinct fuzzy matches when equal-length tokens share both ends', () => {
    const items = prepareSearchItems(['Alpha', 'Arena', 'Alpha'], name => [name]);
    expect(rankPrepared(items, 'arnea')).toEqual(['Arena']);
    expect(rankPrepared(items, 'alhpa')).toEqual(['Alpha', 'Alpha']);
  });

  it('shares equal token boundaries without mixing fields or retaining empty values', () => {
    const rows = [
      ['Alpha Beta', '', 'Gamma'],
      ['Alpha', 'Beta Gamma'],
      ['', 'Delta Echo', 'Foxtrot'],
      ['---', 'Alpha', ''],
      ['', ''],
    ];
    const [first, other, same, punctuation, empty] = prepareSearchItems(rows, row => row);
    expect(first.values).toEqual(['alpha beta', 'gamma']);
    expect(first.fieldTokenOffsets).toEqual([0, 2, 3]);
    expect(other.fieldTokenOffsets).toEqual([0, 1, 3]);
    expect(same.fieldTokenOffsets).toBe(first.fieldTokenOffsets);
    expect(same.fieldTokens).toEqual(['delta', 'echo', 'foxtrot']);
    expect(punctuation.fieldTokenOffsets).toEqual([0, 0, 1]);
    expect(empty.values).toEqual([]);
    expect(empty.fieldTokenOffsets).toEqual([0]);
    expect(rankPrepared([other, first], 'btea')).toEqual([rows[0], rows[1]]);
  });

  it('searches secondary metadata while preferring direct name matches', () => {
    const items = [
      { title: 'Alpha', category: 'Drama' },
      { title: 'Bravo', category: 'Alpha' },
    ];
    expect(rankByFields(items, 'alpha', item => [item.title, item.category]).map(item => item.title))
      .toEqual(['Alpha', 'Bravo']);
  });

  it('returns exactly the full ranking prefix for every Top-K size', () => {
    const items = [
      { title: 'X Alpha', category: 'Drama' },
      { title: 'Alpha', category: 'News' },
      { title: 'Bravo', category: 'Alpha' },
      { title: 'Alhpa', category: 'Sports' },
      { title: 'Alpha Two', category: 'Drama' },
    ];
    const prepared = prepareSearchItems(items, item => [item.title, item.category]);
    const full = rankPrepared(prepared, 'alpha');
    for (let limit = 1; limit <= full.length; limit++) {
      expect(rankPreparedTopK(prepared, 'alpha', limit).items)
        .toEqual(full.slice(0, limit));
    }
  });

  it('skips fuzzy results when direct matches fill Top-K', () => {
    const items = [
      { title: 'Alpha' },
      { title: 'Alpha Two' },
      { title: 'Alhpa' },
    ];
    const prepared = prepareSearchItems(items, item => [item.title]);
    const result = rankPreparedTopK(prepared, 'alpha', 2);
    expect(result.items).toEqual(items.slice(0, 2));
  });

  it('ranks fuzzy matches while direct ones are fewer than the fuzzy fill', () => {
    const items = [
      { title: 'Alpha' },
      { title: `${'x'.repeat(900)} alpha` },
      { title: 'Alhpa' },
    ];
    const prepared = prepareSearchItems(items, item => [item.title]);
    expect(rankPreparedTopK(prepared, 'alpha', 2, 3).items).toEqual([items[0], items[2]]);
    expect(rankPreparedTopK(prepared, 'alpha', 3).items.slice(0, 2)).toEqual([items[0], items[2]]);
  });
});

describe('foldSearchText', () => {
  const slowFold = (value: string) => stripCombiningDiacritics(value.normalize('NFD')).toLowerCase();

  it('folds ASCII exactly as the full Unicode path does', () => {
    let all = '';
    for (let code = 0; code < 128; code++) all += String.fromCharCode(code);
    const corpus = [all, '', ' ', 'ABC News HD', 'A+B_C-D.E/F\\G', '\t\r\n\u0000\u007f', 'MiXeD 123 !?#'];
    let seed = 1;
    for (let i = 0; i < 2000; i++) {
      let value = '';
      for (let j = i % 24; j > 0; j--) {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        value += String.fromCharCode(seed % 128);
      }
      corpus.push(value);
    }
    for (const value of corpus) expect(foldSearchText(value)).toBe(slowFold(value));
  });

  it('still strips accents from non-ASCII text', () => {
    expect(foldSearchText('Caf\u00c9 Ni\u00f1o')).toBe('cafe nino');
    expect(foldSearchText('A\u0301B')).toBe('ab');
  });
});

describe('expanded search queries', () => {
  it('adds the transliteration only when the items use the other script, then the alternatives', () => {
    expect(expandedQueries('shorka', ['Zorbel', 'SHORKA', 'zorbel'], () => true)).toEqual(['shorka', 'шорка', 'Zorbel']);
    expect(expandedQueries('shorka', undefined, script => script === 'latin')).toEqual(['shorka']);
    expect(expandedQueries('shorka', ['quix'], null)).toEqual(['shorka', 'quix']);
  });

  it('looks for a script again once a list grows in place', () => {
    const items = prepareSearchItems([{ name: 'Alpha' }], item => [item.name]);
    expect(preparedHaveScript(items, 'cyrillic')).toBe(false);
    items.push(...prepareSearchItems([{ name: 'Шорка' }], item => [item.name]));
    expect(preparedHaveScript(items, 'cyrillic')).toBe(true);
  });

  it('keeps every match of the query first; others only fill the slots left', () => {
    const results: Record<string, string[]> = { q: ['ch2', 'ch1'], a1: ['ch1', 'ch3'], a2: ['ch4', 'ch5'], a3: ['ch6'] };
    const contributed = new Set<string>();
    expect(rankExpanded(['q', 'a1', 'a2', 'a3'], 4, query => results[query], contributed))
      .toEqual(['ch2', 'ch1', 'ch3', 'ch4']);
    expect([...contributed]).toEqual(['a1', 'a2']);
  });
});

// The ranking as it was before items were skipped by script and synonyms
// bucketed: every item, every variant, sorted in full.
const reference = (() => {
  function withinOneEdit(a: string, b: string): boolean {
    if (Math.abs(a.length - b.length) > 1) return false;
    if (a.length === b.length) {
      let edits = 0;
      for (let i = 0; i < a.length;) {
        if (a[i] === b[i]) { i++; continue; }
        if (edits > 0) return false;
        edits++;
        if (i + 1 < a.length && a[i] === b[i + 1] && a[i + 1] === b[i]) i += 2;
        else i++;
      }
      return true;
    }
    const shorter = a.length < b.length ? a : b;
    const longer = a.length < b.length ? b : a;
    let s = 0;
    let l = 0;
    let edits = 0;
    while (s < shorter.length && l < longer.length) {
      if (shorter[s] === longer[l]) { s++; l++; continue; }
      if (edits > 0) return false;
      edits++;
      l++;
    }
    return true;
  }
  function tokenScore(expanded: string[], tokens: string[], start: number, end: number, strict: boolean): number | null {
    let best: number | null = null;
    expanded.forEach((variant, variantIndex) => {
      for (let t = start; t < end; t++) {
        const token = tokens[t];
        let score: number | null = null;
        if (token === variant) score = variantIndex === 0 ? 0 : 4;
        else if (token.startsWith(variant)) score = variantIndex === 0 ? 1 : 5;
        else if (!strict && variantIndex === 0 && variant.length >= 4 && withinOneEdit(variant, token)) score = 2;
        if (score !== null && (best === null || score < best)) best = score;
      }
    });
    return best;
  }
  function tier(value: string, q: string, pos: number): number {
    return value === q ? 0 : pos === 0 ? 1 : !isLetterOrNumber(value[pos - 1]) ? 2 : 3;
  }
  function rankFields<T>(
    items: PreparedSearchItem<T>[], query: string, limit: number, fuzzyFill: number, multilingual: boolean, strict: boolean,
  ): T[] {
    const q = foldSearchText(query.trim());
    const terms = queryVariants(query, multilingual);
    if (!q || !terms.length || limit <= 0) return [];
    const scored: Array<{ item: T; score: number; idx: number }> = [];
    const direct = new Set<number>();
    items.forEach((prepared, idx) => {
      let best: number | null = null;
      prepared.values.forEach((value, field) => {
        const pos = value.indexOf(q);
        if (pos === -1 || (strict && tier(value, q, pos) === 3)) return;
        const score = tier(value, q, pos) * 1000 + field * 100 + pos * 10 + value.length;
        if (best === null || score < best) best = score;
      });
      if (best === null) return;
      direct.add(idx);
      scored.push({ item: prepared.item, score: best, idx });
    });
    if (direct.size < fuzzyFill) {
      items.forEach((prepared, idx) => {
        if (direct.has(idx)) return;
        let total = 10000;
        for (const term of terms) {
          let best: number | null = null;
          for (let field = 0; field < prepared.values.length; field++) {
            const score = tokenScore(
              term, prepared.fieldTokens, prepared.fieldTokenOffsets[field], prepared.fieldTokenOffsets[field + 1], strict,
            );
            if (score !== null && (best === null || score + field * 10 < best)) best = score + field * 10;
          }
          if (best === null) return;
          total += best;
        }
        scored.push({ item: prepared.item, score: total, idx });
      });
    }
    return scored.sort((a, b) => a.score - b.score || a.idx - b.idx).slice(0, limit).map(value => value.item);
  }
  function rankNames<T>(index: PreparedNameSearchIndex<T>, query: string, limit: number, strict: boolean): T[] {
    const q = foldSearchText(query.trim());
    if (!q || limit <= 0) return [];
    const scored: Array<{ item: T; tier: number; pos: number; len: number; idx: number }> = [];
    index.values.forEach((value, idx) => {
      const pos = value.indexOf(q);
      if (pos === -1 || (strict && tier(value, q, pos) === 3)) return;
      scored.push({ item: index.items[idx], tier: tier(value, q, pos), pos, len: value.length, idx });
    });
    return scored
      .sort((a, b) => a.tier - b.tier || a.pos - b.pos || a.len - b.len || a.idx - b.idx)
      .slice(0, limit)
      .map(value => value.item);
  }
  return { rankFields, rankNames };
})();

describe('settled ranking by script', () => {
  const WORDS = [
    'alpha', 'bravo', 'shorka', 'shork', 'shorkа', 'sports', 'sport', 'football', 'futbol', 'soccer', 'kino',
    'kinoteka', 'news', 'novosti', 'abce', 'abcd', 'zzz', 'hd', '24', 'current', 'affairs', 'channel', 'spotr',
    'шорка', 'шорк', 'шорки', 'спорт', 'спортивный', 'футбол', 'фоотбалл', 'кино', 'новости', 'канал', 'абвг',
    'зззз', 'щука', 'Їжак', 'новини', 'спорті', 'ґанок', 'єва', 'abcд', 'шоrка', 'sportтв', '体育', 'Fußball',
    'fútbol', 'çocuk', 'x-1', 'a.b', 'ZORBEL', 'zorbеl',
  ];
  const QUERIES = [
    'shorka', 'Shorka 24', 'sport', 'sports', 'football', 'futbol', 'kino', 'novosti', 'news', 'current affairs',
    'find me sport', 'abcд', 'abce', 'шорка', 'спорт', 'футбол', 'Їжак', 'yizhak', 'hanok', 'ganok', 'zzzz', 'spotr',
    'soccer hd', '体育', 'fußball', 'channel 2', 'a', '24', 'x', 'shork', 'zorbel', 'shorkа', 'abcde', 'спрот',
  ];
  let seed = 12345;
  const random = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 0x100000000;
  };
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
  const field = (): string => {
    if (random() < 0.1) return '';
    const words: string[] = [];
    const count = 1 + Math.floor(random() * 3);
    for (let i = 0; i < count; i++) words.push(random() < 0.2 ? pick(WORDS).toUpperCase() : pick(WORDS));
    return words.join(random() < 0.8 ? ' ' : '-');
  };
  const entries = (count: number, from: number): Array<{ id: number; fields: string[] }> =>
    Array.from({ length: count }, (_, i) => ({ id: from + i, fields: Array.from({ length: 1 + Math.floor(random() * 3) }, field) }));
  const ids = (list: Array<{ id: number }>): number[] => list.map(entry => entry.id);

  function compareFields(items: PreparedSearchItem<{ id: number }>[], label: string): void {
    const query = pick(QUERIES);
    const limit = pick([1, 3, 8, 20]);
    const fuzzyFill = pick([0, 1, limit, 100]);
    const strict = random() < 0.25;
    const settled = random() < 0.75;
    const alternatives = random() < 0.3 ? [pick(QUERIES), pick(QUERIES)] : undefined;
    const queries = expandedQueries(query, alternatives, settled ? script => preparedHaveScript(items, script) : null);
    const expectedTerms = new Set<string>();
    const actualTerms = new Set<string>();
    const expected = rankExpanded(
      queries, limit, q => reference.rankFields(items, q, limit, fuzzyFill, settled, strict), expectedTerms,
    );
    const actual = rankExpanded(
      queries,
      limit,
      q => rankPreparedTopK(items, q, limit, fuzzyFill, settled, strict, settled || q !== queries[0]).items,
      actualTerms,
    );
    const context = `${label} ${JSON.stringify({ query, limit, fuzzyFill, strict, settled, alternatives })}`;
    expect(ids(actual), context).toEqual(ids(expected));
    expect([...actualTerms], context).toEqual([...expectedTerms]);
  }

  it('ranks channel fields exactly as the full scan did', () => {
    for (let list = 0; list < 300; list++) {
      const items = prepareSearchItems(entries(Math.floor(random() * 60), 0), entry => entry.fields);
      for (let run = 0; run < 6; run++) compareFields(items, `list ${String(list)}`);
      const subset = items.filter(() => random() < 0.5);
      for (let run = 0; run < 3; run++) compareFields(subset, `subset of list ${String(list)}`);
      items.push(...prepareSearchItems(entries(1 + Math.floor(random() * 10), items.length), entry => entry.fields));
      for (let run = 0; run < 3; run++) compareFields(items, `grown list ${String(list)}`);
    }
  });

  it('ranks names exactly as the full scan did', () => {
    for (let list = 0; list < 200; list++) {
      const index = prepareNameSearchItems(
        Array.from({ length: Math.floor(random() * 60) }, (_, id) => ({ id, name: field() })),
      );
      let offset = 0;
      const packed = {
        text: index.values.join(''),
        ends: new Uint32Array(index.values.map(value => (offset += value.length))),
      };
      for (let run = 0; run < 6; run++) {
        const query = pick(QUERIES);
        const limit = pick([1, 3, 8, 20]);
        const strict = random() < 0.25;
        const queries = expandedQueries(query, undefined, () => true);
        const expected = rankExpanded(queries, limit, q => reference.rankNames(index, q, limit, strict));
        const actual = rankExpanded(queries, limit, q => rankPreparedNamesTopK(index, q, limit, strict, true).items);
        expect(ids(actual), JSON.stringify({ query, limit, strict })).toEqual(ids(expected));
        const positions = rankExpanded(queries, limit, q => rankPackedNamesTopK(packed, q, limit, strict).items);
        expect(positions, JSON.stringify({ query, limit, strict })).toEqual(ids(expected));
      }
    }
  });

  it('keeps a typo that drops the only character of a script', () => {
    const items = prepareSearchItems([{ id: 0, fields: ['abce'] }, { id: 1, fields: ['шорк'] }], entry => entry.fields);
    expect(ids(rankPreparedTopK(items, 'abcд', 8, 8, false, false, true).items)).toEqual([0]);
    expect(ids(rankPreparedTopK(items, 'abcд', 8, 8, false, true, true).items)).toEqual([]);
    expect(ids(rankPreparedTopK(items, 'shorka', 8, 8, false, false, true).items)).toEqual([]);
  });

  it('keeps a synonym in another script', () => {
    const items = prepareSearchItems([{ id: 0, fields: ['Футбол 1'] }, { id: 1, fields: ['Alpha'] }], entry => entry.fields);
    expect(ids(rankPreparedTopK(items, 'football', 8, 8, true, false, true).items)).toEqual([0]);
  });

  it('works out the scripts again once a list grows in place', () => {
    const items = prepareSearchItems([{ id: 0, fields: ['Alpha'] }], entry => entry.fields);
    expect(ids(rankPreparedTopK(items, 'шорка', 8, 8, true, false, true).items)).toEqual([]);
    items.push(...prepareSearchItems([{ id: 1, fields: ['Шорка'] }], entry => entry.fields));
    expect(ids(rankPreparedTopK(items, 'шорка', 8, 8, true, false, true).items)).toEqual([1]);
    const names: PreparedNameSearchIndex<number> = { items: [0], values: ['alpha'] };
    expect(rankPreparedNamesTopK(names, 'шорка', 8, false, true).items).toEqual([]);
    names.items.push(1);
    names.values.push('шорка');
    expect(rankPreparedNamesTopK(names, 'шорка', 8, false, true).items).toEqual([1]);
  });
});
