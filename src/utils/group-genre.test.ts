import { describe, it, expect } from 'vitest';
import { detectGroupLanguage, groupGenre, isAdultGroupName, playlistLanguage } from './group-genre';

describe('detectGroupLanguage and playlistLanguage', () => {
  it('reads the language from a country prefix or flag', () => {
    expect(detectGroupLanguage('FR| Sport')).toBe('fr');
    expect(detectGroupLanguage('UK | Kids')).toBe('en');
    expect(detectGroupLanguage('UA: Новини')).toBe('uk');
    expect(detectGroupLanguage('[PL] Filmy')).toBe('pl');
    expect(detectGroupLanguage('🇩🇪 Kinder')).toBe('de');
    expect(detectGroupLanguage('🇧🇷 Filmes')).toBe('pt-BR');
    expect(detectGroupLanguage('|FR| Sport')).toBe('fr');
    expect(detectGroupLanguage('VIP FR: Sport')).toBe('fr');
    expect(detectGroupLanguage('FR \u258e Sport')).toBe('fr');
    expect(detectGroupLanguage('## FR ## Sport')).toBe('fr');
  });

  it('reads the language from letters only one UI language uses', () => {
    expect(detectGroupLanguage('Дитячі')).toBe('uk');
    expect(detectGroupLanguage('Сериалы')).toBe('ru');
    expect(detectGroupLanguage('Alışveriş')).toBe('tr');
    expect(detectGroupLanguage('Dla dorosłych')).toBe('pl');
    expect(detectGroupLanguage('电影')).toBe('zh-CN');
  });

  it('finds no language without a hint', () => {
    expect(detectGroupLanguage('Sports')).toBeNull();
    expect(detectGroupLanguage('TV-Shows')).toBeNull();
    expect(detectGroupLanguage('Новости')).toBeNull();
  });

  it('takes the playlist language from a majority of hinted groups', () => {
    expect(playlistLanguage(['Telenovelas', 'Teletienda', 'Sports', 'Movies'])).toBe('es');
    expect(playlistLanguage(['FR| Films', 'FR| Sport', 'DE| Kino'])).toBe('fr');
    expect(playlistLanguage(['FR| Films', 'DE| Kino'])).toBeNull();
    expect(playlistLanguage(['Sports', 'Movies'])).toBeNull();
    // A brand keyword belongs to no UI language, so it doesn't void the vote.
    expect(playlistLanguage(['Kids Disney', 'News CNN', 'Movies'])).toBe('en');
    expect(playlistLanguage(['Islam TV', 'Islamic', 'Quran', 'Movies'])).not.toBe('tr');
    const huge = Array.from({ length: 50_000 }, (_, i) => (i % 2 ? 'Telenovelas' : 'Teletienda'));
    expect(playlistLanguage(huge)).toBe('es');
  });
});

describe('isAdultGroupName', () => {
  it('detects adult groups even when a higher-priority genre matches', () => {
    expect(isAdultGroupName('Adult')).toBe(true);
    expect(isAdultGroupName('XXX 18+')).toBe(true);
    expect(isAdultGroupName('Kids XXX')).toBe(true);
    expect(isAdultGroupName('成人')).toBe(true);
    for (const name of ['La Sexta', 'Sexta', 'Sexto Sentido', 'The Penthouse']) {
      expect([name, groupGenre(name)]).not.toEqual([name, 'adult']);
    }
    for (const name of ['La Sexta', 'Sexto Sentido', 'Sextas', 'Sexteto', 'Kids 2018+', 'News 2021+']) {
      expect([name, isAdultGroupName(name)]).toEqual([name, false]);
    }
    for (const name of [
      'Hentai', '18 Plus', '18 +', '+ 18', 'FSK 18', 'Babestation', 'Redlight', 'PenthouseTV',
      'Sextape', 'Sexting', 'FSK18', 'NSFW', 'R18', 'X-Rated', 'Plus 18', 'Over 18', 'MILF',
      '18plus', 'Plus18', 'Over18', 'R-18', 'R 18', 'Interdit -18', '18 ans', 'Hardcore',
      'Fetish', 'Brasileirinhas', 'Русская ночь', 'Private TV', 'Adult Hits',
      'Порно', 'Секс', 'Sex', 'Sexo', 'Seks', 'Sexe', '色情', 'EXXXTRA',
      'Erotikfilme', 'Erotika', 'Erotisch', 'Erotyczne', 'Erwachsenenfilme',
      'Für Erwachsenen', 'Sexfilme', 'BrazzersTV', 'PlayboyTV', 'Sex+',
    ]) {
      expect([name, isAdultGroupName(name)]).toEqual([name, true]);
    }
    expect(isAdultGroupName('Kids')).toBe(false);
    expect(isAdultGroupName('News')).toBe(false);
  });
});
