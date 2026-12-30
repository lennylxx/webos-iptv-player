import { describe, expect, it } from 'vitest';
import type { AudioOption, SubtitleOption } from '../types';
import {
  languageRank,
  languageTarget,
  pickByLanguage,
  resolveAudioIndex,
  resolveSubtitleIndex,
  sameLanguage,
  tmdbLanguageTarget,
} from './track-language';

function audio(lang: string, isDefault = false, name = ''): Omit<AudioOption, 'index'> {
  return { name, lang, isDefault, active: isDefault };
}

function audioList(...items: Array<Omit<AudioOption, 'index'>>): AudioOption[] {
  return items.map((item, index) => ({ ...item, index }));
}

function subtitle(lang: string, extra: Partial<SubtitleOption> = {}): Omit<SubtitleOption, 'index'> {
  return { name: '', lang, isDefault: false, isForced: false, active: false, ...extra };
}

function subtitleList(...items: Array<Omit<SubtitleOption, 'index'>>): SubtitleOption[] {
  return items.map((item, index) => ({ ...item, index }));
}

describe('languageTarget', () => {
  it('folds 3-letter codes and keeps a region', () => {
    expect(languageTarget('fre')).toEqual({ lang: 'fr', region: '' });
    expect(languageTarget('pt-BR')).toEqual({ lang: 'pt', region: 'br' });
    expect(languageTarget('es-MX')).toEqual({ lang: 'es', region: '419' });
    expect(languageTarget('zh-Hant')).toEqual({ lang: 'zh', region: 'tw' });
    expect(languageTarget('und')).toBeNull();
    expect(languageTarget('')).toBeNull();
  });
});

describe('tmdbLanguageTarget', () => {
  it('takes the region from the production country', () => {
    expect(tmdbLanguageTarget('pt', ['BR'])).toEqual({ lang: 'pt', region: 'br' });
    expect(tmdbLanguageTarget('pt', ['PT'])).toEqual({ lang: 'pt', region: 'pt' });
    expect(tmdbLanguageTarget('pt', [])).toEqual({ lang: 'pt', region: '' });
    expect(tmdbLanguageTarget('es', ['MX'])).toEqual({ lang: 'es', region: '419' });
  });

  it('reads "br" as Breton and "cn" as Cantonese, not as countries', () => {
    expect(tmdbLanguageTarget('br', ['FR'])?.lang).toBe('br');
    expect(tmdbLanguageTarget('cn', ['HK'])).toEqual({ lang: 'yue', region: '' });
  });

  it('gives no target for no language', () => {
    expect(tmdbLanguageTarget('xx', [])).toBeNull();
    expect(tmdbLanguageTarget('', ['US'])).toBeNull();
  });
});

describe('languageRank', () => {
  it('ranks the named region, then no region, then another region', () => {
    const target = { lang: 'pt', region: 'br' };
    expect(languageRank('pt-BR', target)).toBe(3);
    expect(languageRank('por', target)).toBe(2);
    expect(languageRank('pt-PT', target)).toBe(1);
    expect(languageRank('es', target)).toBe(0);
  });

  it('matches a Cantonese track by its Chinese tags', () => {
    expect(languageRank('yue', { lang: 'yue', region: '' })).toBe(2);
    expect(languageRank('zh-yue', { lang: 'yue', region: '' })).toBe(2);
    expect(languageRank('zh-HK', { lang: 'yue', region: '' })).toBe(1);
    expect(languageRank('zh-HK', { lang: 'zh', region: 'tw' })).toBe(1);
    expect(languageRank('zh-CN', { lang: 'yue', region: '' })).toBe(0);
  });
});

describe('pickByLanguage', () => {
  const target = { lang: 'pt', region: 'br' };

  it('takes the Brazilian track over the Portuguese one', () => {
    expect(pickByLanguage(audioList(audio('pt-PT', true), audio('pt-BR')), target)?.index).toBe(1);
  });

  it('takes a plain Portuguese track before another region', () => {
    expect(pickByLanguage(audioList(audio('pt-PT'), audio('por')), target)?.index).toBe(1);
  });

  it('falls back to another region rather than another language', () => {
    expect(pickByLanguage(audioList(audio('l1', true), audio('pt-PT')), target)?.index).toBe(1);
  });

  it('prefers the default among equals and finds nothing in another language', () => {
    expect(pickByLanguage(audioList(audio('fr'), audio('fra', true)), { lang: 'fr', region: '' })?.index).toBe(1);
    expect(pickByLanguage(audioList(audio('l1')), target)).toBeUndefined();
  });
});

describe('sameLanguage', () => {
  it('ignores regions and code lengths', () => {
    expect(sameLanguage('fre', 'fr-FR')).toBe(true);
    expect(sameLanguage('zh-CN', 'chi')).toBe(true);
    expect(sameLanguage('fr', 'de')).toBe(false);
    expect(sameLanguage('', 'fr')).toBe(false);
  });
});

describe('resolveAudioIndex', () => {
  // A dubbed copy: the dub is the default, the original second.
  const dubbed = audioList(audio('l1', true), audio('fre'));

  it('plays the setting language over the default track', () => {
    expect(resolveAudioIndex(dubbed, null, { lang: 'fr', region: '' })).toEqual({ index: 1, source: 'setting' });
  });

  it('keeps a remembered pick over the setting', () => {
    expect(resolveAudioIndex(dubbed, { name: '', lang: 'l1' }, { lang: 'fr', region: '' }))
      .toEqual({ index: 0, source: 'saved' });
  });

  it('keeps the default track when no track has the language', () => {
    expect(resolveAudioIndex(dubbed, null, { lang: 'de', region: '' })).toEqual({ index: 0, source: 'default' });
    expect(resolveAudioIndex(dubbed, null, null)).toEqual({ index: 0, source: 'default' });
  });

  it('matches a regional HLS tag to a plain setting', () => {
    expect(resolveAudioIndex(audioList(audio('l1', true), audio('fr-FR')), null, { lang: 'fr', region: '' }).index)
      .toBe(1);
  });
});

describe('resolveSubtitleIndex', () => {
  const setting = { target: { lang: 'tr', region: '' }, hideWithSameAudio: true };
  const tracks = subtitleList(subtitle('tur'), subtitle('en'), subtitle('tr', { isForced: true }));

  it('shows the setting language when the audio is another language', () => {
    expect(resolveSubtitleIndex(tracks, null, 'fre', setting)).toEqual({ index: 0, source: 'setting' });
  });

  it('keeps subtitles off when the audio already speaks the language', () => {
    expect(resolveSubtitleIndex(tracks, null, 'tur', setting)).toEqual({ index: 2, source: 'default' });
    const unforced = subtitleList(subtitle('tur'), subtitle('en'));
    expect(resolveSubtitleIndex(unforced, null, 'tr-TR', setting)).toEqual({ index: -1, source: 'default' });
  });

  it('shows them in the audio language too once the toggle is off', () => {
    expect(resolveSubtitleIndex(tracks, null, 'tur', { ...setting, hideWithSameAudio: false }))
      .toEqual({ index: 0, source: 'setting' });
  });

  it('keeps a remembered pick, Off or a track in the audio language, over the setting', () => {
    expect(resolveSubtitleIndex(tracks, { off: true, name: '', lang: '' }, 'fre', setting))
      .toEqual({ index: -1, source: 'saved' });
    expect(resolveSubtitleIndex(tracks, { off: false, name: '', lang: 'tr' }, 'tur', setting))
      .toEqual({ index: 0, source: 'saved' });
  });

  it('falls back to the setting when a remembered track is missing', () => {
    expect(resolveSubtitleIndex(tracks, { off: false, name: 'Track 9', lang: 'l9' }, 'fre', setting))
      .toEqual({ index: 0, source: 'setting' });
  });

  it('takes a forced track in the language only when no full one exists', () => {
    const forcedOnly = subtitleList(subtitle('en'), subtitle('tr', { isForced: true }));
    expect(resolveSubtitleIndex(forcedOnly, null, 'fre', setting)).toEqual({ index: 1, source: 'setting' });
  });

  it('with no setting, shows only a forced track in the audio language', () => {
    expect(resolveSubtitleIndex(tracks, null, 'tur', null)).toEqual({ index: 2, source: 'default' });
    expect(resolveSubtitleIndex(tracks, null, 'fre', null)).toEqual({ index: -1, source: 'default' });
    expect(resolveSubtitleIndex(tracks, null, 'fre', null, '')).toEqual({ index: 2, source: 'default' });
  });
});
