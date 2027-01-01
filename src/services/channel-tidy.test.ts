import { describe, expect, it } from 'vitest';
import { genreGroupKey, isGenericGroup, isSafeCleanup, nameParts, planTidy, type TidyChannel } from './channel-tidy';

function ch(key: string, name: string, group = 'Uncategorized', tvgId = ''): TidyChannel {
  return { key, name, group, tvgId, tvgShift: 0, playlist: 'p1' };
}

describe('nameParts', () => {
  it.each([
    ['|UK| Alpha News HD', 'Alpha News', 'UK', 2],
    ['[FHD] Alpha News', 'Alpha News', '', 3],
    ['UK: Alpha News ᴴᴰ', 'Alpha News', 'UK', 2],
    ['★ Alpha News (UHD) ★', 'Alpha News', '', 4],
    ['Alpha News [UK HD] HEVC', 'Alpha News', 'UK', 2],
    ['Alpha News 4K', 'Alpha News', '', 4],
    ['Alpha News SD', 'Alpha News', '', 0],
    ['Alpha News backup 2', 'Alpha News', '', 1],
  ])('%s', (name, core, country, quality) => {
    const parts = nameParts(name);
    expect(parts.core).toBe(core);
    expect(parts.country).toBe(country);
    expect(parts.quality).toBe(quality);
  });

  it('keeps words that only look like tags', () => {
    expect(nameParts('Alpha Hd').core).toBe('Alpha Hd');
    expect(nameParts('Alpha +1').core).toBe('Alpha +1');
    expect(nameParts('Alpha 24').core).toBe('Alpha 24');
    expect(nameParts('Radio Alt').core).toBe('Radio Alt');
    expect(nameParts('HD').core).toBe('HD');
  });

  it('marks backups and keeps the leading country tag as written', () => {
    expect(nameParts('Alpha (backup)').backup).toBe(true);
    expect(nameParts('Alpha [alt]').backup).toBe(true);
    expect(nameParts('|UK| Alpha HD').withCountry).toBe('|UK| Alpha');
    expect(nameParts('UK: Alpha HD').withCountry).toBe('UK: Alpha');
  });

  it('reads a flag as the country', () => {
    expect(nameParts('\ud83c\uddec\ud83c\udde7 Alpha').country).toBe('UK');
    expect(nameParts('\ud83c\uddec\ud83c\udde7 Alpha').core).toBe('Alpha');
  });
});

describe('planTidy', () => {
  it('hides the lower-quality and backup streams of one channel and keeps the best', () => {
    const plan = planTidy([
      ch('a', 'Alpha News SD', 'News'),
      ch('b', 'Alpha News FHD', 'News'),
      ch('c', 'Alpha News FHD (backup)', 'News'),
      ch('d', 'Beta News', 'News'),
    ]);
    expect(plan).toEqual([
      { kind: 'hide', key: 'a', keeper: 'b' },
      { kind: 'rename', key: 'b', name: 'Alpha News' },
      { kind: 'hide', key: 'c', keeper: 'b' },
    ]);
  });

  it.each([
    ['Alpha', 'Ałpha', ''],
    ['Bright', 'Brıght', ''],
    ['Alpha 1', 'Alpha 10', 'g1'],
    ['Alpha', 'Alpha North', 'g1'],
  ])('does not hide %s or %s in either order', (first, second, guide) => {
    const rows = [ch('a', first, 'News', guide), ch('b', second, 'News', guide)];
    for (const list of [rows, rows.slice().reverse()]) {
      expect(planTidy(list).filter(item => item.kind === 'hide')).toEqual([]);
    }
  });

  it('keeps unknown feeds separate when guide IDs conflict', () => {
    const rows = [ch('a', 'Alpha SD', 'News', 'g1'), ch('b', 'Alpha HD', 'News', 'g1'),
      ch('c', 'Alpha SD', 'News', 'g2'), ch('d', 'Alpha FHD', 'News')];
    expect(planTidy(rows).filter(item => item.kind === 'hide')).toEqual([{ kind: 'hide', key: 'a', keeper: 'b' }]);
  });

  it('keeps the higher quality of each distinct spelling', () => {
    const rows = [ch('a', 'Ałpha SD'), ch('b', 'Alpha HD'), ch('c', 'Ałpha FHD')];
    expect(planTidy(rows).filter(item => item.kind === 'hide')).toEqual([{ kind: 'hide', key: 'a', keeper: 'c' }]);
  });

  it('keeps the better stream after a clean-up took the quality out of its name', () => {
    const plan = planTidy([ch('a', 'Alpha HD', 'News'), { ...ch('b', 'Alpha', 'News'), sourceName: 'Alpha UHD' }]);
    expect(plan).toEqual([{ kind: 'hide', key: 'a', keeper: 'b' }]);
  });

  it.each(['Alpha Backup', 'Alpha [Geo-blocked]'])('keeps the main stream over %s once that was cleaned up', (sourceName) => {
    const plan = planTidy([{ ...ch('a', 'Alpha', 'News'), sourceName }, ch('b', 'Alpha', 'News')]);
    expect(plan).toEqual([{ kind: 'hide', key: 'a', keeper: 'b' }]);
  });

  it('tells cleaned-up names apart by the country the provider gives', () => {
    const cleaned = (key: string, sourceName: string) => ({ ...ch(key, 'Alpha', 'News'), sourceName });
    expect(planTidy([cleaned('a', 'UK: Alpha'), cleaned('b', 'US: Alpha')])).toEqual([]);
    expect(planTidy([cleaned('a', 'UK: Alpha HD'), ch('b', 'UK: Alpha', 'News')]).filter(item => item.kind === 'hide'))
      .toEqual([{ kind: 'hide', key: 'b', keeper: 'a' }]);
  });

  it('goes by the viewer\'s own name over the provider\'s', () => {
    const named = (key: string, name: string, sourceName: string) => ({ ...ch(key, name, 'News'), sourceName });
    expect(planTidy([named('a', 'Bravo', 'Alpha'), named('b', 'Charlie', 'Alpha')])).toEqual([]);
    expect(planTidy([named('a', 'My Alpha HD', 'Bravo FHD')])).toEqual([{ kind: 'rename', key: 'a', name: 'My Alpha' }]);
    expect(planTidy([named('a', 'Alpha UHD', 'Alpha HD'), ch('b', 'Alpha FHD', 'News')])[1])
      .toEqual({ kind: 'hide', key: 'b', keeper: 'a' });
  });

  it('does not treat a guide id alone as proof of a shared name', () => {
    const plan = planTidy([
      { ...ch('a', 'Alpha', 'News', 'alpha.id'), tvgShift: 0 },
      { ...ch('b', 'Alpha One', 'News', 'alpha.id'), tvgShift: 0 },
      { ...ch('c', 'Alpha +1', 'News', 'alpha.id'), tvgShift: 1 },
      ch('d', 'UK: Bravo', 'News'),
      ch('e', 'US: Bravo', 'News'),
    ]);
    expect(plan.filter(item => item.kind === 'hide')).toEqual([]);
  });

  it.each([[[0, 1, 2, 3]], [[1, 2, 0, 3]], [[3, 2, 1, 0]]])(
    'keeps the regions of one guide id apart, whatever their order: %j', (order) => {
      const channels = [
        ch('a', 'Alpha', 'News', 'alpha.id'),
        ch('b', 'Alpha North HD', 'News', 'alpha.id'),
        ch('c', 'Alpha South', 'News', 'alpha.id'),
        ch('d', 'Alpha North SD', 'News', 'alpha.id'),
      ];
      const plan = planTidy(order.map(index => channels[index]));
      expect(plan.filter(item => item.kind === 'hide')).toEqual([{ kind: 'hide', key: 'd', keeper: 'b' }]);
    });

  it('never joins channels of two playlists, by name or by guide id', () => {
    const plan = planTidy([
      ch('a', 'Alpha News FHD', 'News', 'alpha'),
      { ...ch('b', 'Alpha News SD', 'News', 'alpha'), playlist: 'p2' },
      { ...ch('c', 'Alpha News HD', 'News'), playlist: 'p2' },
    ]);
    expect(plan.filter(item => item.kind === 'hide')).toEqual([{ kind: 'hide', key: 'b', keeper: 'c' }]);
  });

  it('drops a country tag only where it says nothing', () => {
    expect(planTidy([ch('a', 'UK: Alpha', 'News'), ch('b', 'UK: Bravo', 'News')])).toEqual([
      { kind: 'rename', key: 'a', name: 'Alpha' },
      { kind: 'rename', key: 'b', name: 'Bravo' },
    ]);
    // Countries mix in one group: the tag stays, the quality goes.
    expect(planTidy([ch('a', 'UK: Alpha HD', 'News'), ch('b', 'US: Bravo', 'News')])).toEqual([
      { kind: 'rename', key: 'a', name: 'UK: Alpha' },
    ]);
    // The group names the country already.
    expect(planTidy([ch('a', 'UK: Alpha', 'UK News'), ch('b', 'US: Bravo', 'US News')])).toEqual([
      { kind: 'rename', key: 'a', name: 'Alpha' },
      { kind: 'rename', key: 'b', name: 'Bravo' },
    ]);
  });

  it('moves channels out of a catch-all group by country while countries mix, else by stated genre', () => {
    expect(planTidy([ch('a', 'UK: Alpha'), ch('b', 'US: Bravo')])).toEqual([
      { kind: 'rename', key: 'a', name: 'Alpha' },
      { kind: 'group', key: 'a', target: { country: 'UK' } },
      { kind: 'rename', key: 'b', name: 'Bravo' },
      { kind: 'group', key: 'b', target: { country: 'US' } },
    ]);
    expect(planTidy([ch('a', 'Alpha Sports'), ch('b', 'Bravo Kids', ''), ch('c', 'Charlie')])).toEqual([
      { kind: 'group', key: 'a', target: { genre: 'sports' } },
      { kind: 'group', key: 'b', target: { genre: 'kids' } },
    ]);
    // A real group is left alone.
    expect(planTidy([ch('a', 'Alpha Sports', 'Favorites of mine')])).toEqual([]);
  });

  it('never files a channel under an adult genre', () => {
    expect(planTidy([ch('a', 'Alpha XXX')])).toEqual([]);
  });
});

describe('isGenericGroup', () => {
  it.each(['', 'Uncategorized', 'OTHER', 'No group', '其他'])('%s is a catch-all', (group) => {
    expect(isGenericGroup(group)).toBe(true);
  });
  it('a named group is not', () => expect(isGenericGroup('News')).toBe(false));
});

describe('genreGroupKey', () => {
  const groups = (...labels: string[]) => labels.map((label, i) => ({ key: `k${String(i)}`, label }));

  it('finds the group named for the genre, whatever the UI language calls it', () => {
    expect(genreGroupKey('sports', groups('News', 'Sports', 'Movies'))).toBe('k1');
  });
  it('reads a group named in another language', () => {
    expect(genreGroupKey('sports', groups('News', '体育'))).toBe('k1');
  });
  it('is null when no group states the genre', () => {
    expect(genreGroupKey('sports', groups('News', 'Group 1', 'Movies'))).toBeNull();
  });
});

describe('isSafeCleanup', () => {
  it('accepts a name that only drops parts', () => {
    expect(isSafeCleanup('◉ ALPHA ⁵⁰ᶠᵖˢ News ◉', 'ALPHA News')).toBe(true);
    expect(isSafeCleanup('Alpha +1 [Multi]', 'Alpha +1')).toBe(true);
  });

  it('rejects a reworded, invented, or unchanged name, or a dropped number', () => {
    expect(isSafeCleanup('Alpha News', 'Bravo News')).toBe(false);
    expect(isSafeCleanup('Alpha News', 'Alpha News Channel')).toBe(false);
    expect(isSafeCleanup('Alpha News', 'Alpha News')).toBe(false);
    expect(isSafeCleanup('Alpha +1', 'Alpha')).toBe(false);
    expect(isSafeCleanup('Alpha 24', 'Alpha')).toBe(false);
    expect(isSafeCleanup('Alpha', 'A')).toBe(false);
  });
});
