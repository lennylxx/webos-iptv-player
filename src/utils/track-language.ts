import type { AudioOption, AudioPref, SubtitleOption, SubtitlePref } from '../types';
import { chooseAudioIndex, isPrefMatch } from './audio-tracks';
import { chooseSubtitleIndex, isSubtitlePrefMatch, languageKey, subtitleTag } from './subtitle-tracks';

/** A language a setting asks for: its comparable code and, if it names one, its region. */
export interface LanguageTarget {
  lang: string;
  region: string;
}

export { ORIGINAL_AUDIO } from '../../shared/subtitle-languages';

const CANTONESE = 'yue';

// Split a track or setting tag into a comparable language and region:
// fre → fr, pt-BR → pt + br, es-MX → es + 419, zh-Hant → zh + tw.
export function languageTarget(tag: string): LanguageTarget | null {
  const normalized = subtitleTag(tag).toLowerCase();
  const [primary, ...rest] = normalized.split('-');
  const lang = languageKey(primary);
  if (!lang) return null;
  if (lang === 'zh' && rest[0] === 'yue') return { lang: CANTONESE, region: '' };
  const region = rest.find(part => /^([a-z]{2}|\d{3})$/.test(part)) ?? '';
  return { lang, region };
}

// TMDB gives the original language without a region (and "cn" for
// Cantonese); its production country stands in for the region.
export function tmdbLanguageTarget(language: string, countries: readonly string[]): LanguageTarget | null {
  const code = language.trim().toLowerCase();
  if (!/^[a-z]{2,3}$/.test(code) || code === 'xx') return null;
  if (code === 'cn') return { lang: CANTONESE, region: '' };
  const country = countries.find(item => /^[a-z]{2}$/i.test(item.trim()));
  if (!country) return languageTarget(code);
  return languageTarget(`${code}-${country.trim()}`);
}

// 3: the region named, 2: no region on one side, 1: another region, 0: another language.
export function languageRank(trackLang: string, target: LanguageTarget): number {
  const track = languageTarget(trackLang);
  // Hong Kong audio is most often Cantonese, written Chinese there is not.
  if (track && target.lang === CANTONESE && track.lang === 'zh' && track.region === 'hk') return 1;
  if (!track || track.lang !== target.lang) return 0;
  if (!target.region || !track.region) return 2;
  return track.region === target.region ? 3 : 1;
}

/** The option closest to `target`: best rank, then the stream's default, then the first. */
export function pickByLanguage<T extends { index: number; lang: string; isDefault: boolean }>(
  options: readonly T[],
  target: LanguageTarget,
): T | undefined {
  let best: T | undefined;
  let bestRank = 0;
  for (const option of options) {
    const rank = languageRank(option.lang, target);
    if (rank > bestRank || (rank === bestRank && rank > 0 && option.isDefault && !best?.isDefault)) {
      best = option;
      bestRank = rank;
    }
  }
  return best;
}

/** Whether two tags name one language, whatever their regions. */
export function sameLanguage(a: string, b: string): boolean {
  const left = languageTarget(a);
  const right = languageTarget(b);
  return !!left && !!right && left.lang === right.lang;
}

/** What decided a track: a remembered pick, the app's language setting, or the stream. */
export type TrackPickSource = 'saved' | 'setting' | 'default';

/** The remembered pick when it matches, else the setting's language, else the stream default. */
export function resolveAudioIndex(
  options: readonly AudioOption[],
  pref: AudioPref | null,
  target: LanguageTarget | null,
): { index: number; source: TrackPickSource } {
  const index = chooseAudioIndex(options.slice(), pref);
  if (index < 0) return { index, source: 'default' };
  if (isPrefMatch(options.find(option => option.index === index), pref)) return { index, source: 'saved' };
  const pick = target ? pickByLanguage(options, target) : undefined;
  return pick ? { index: pick.index, source: 'setting' } : { index, source: 'default' };
}

/** The app-wide subtitle language, and whether audio in it keeps subtitles off. */
export interface SubtitleLanguageSetting {
  target: LanguageTarget;
  hideWithSameAudio: boolean;
}

/** The remembered pick (Off included) when it matches, else a track in the
 *  setting's language unless the audio already speaks it, else the stream's
 *  forced track, else Off (-1). */
export function resolveSubtitleIndex(
  options: readonly SubtitleOption[],
  pref: SubtitlePref | null,
  audioLang: string,
  setting: SubtitleLanguageSetting | null,
  // The language a forced track must be in; '' lets any forced track show.
  forcedLang = audioLang,
): { index: number; source: TrackPickSource } {
  const list = options.slice();
  if (pref) {
    const index = chooseSubtitleIndex(list, pref, forcedLang);
    if (pref.off || isSubtitlePrefMatch(list.find(option => option.index === index), pref)) {
      return { index, source: 'saved' };
    }
  }
  const heard = audioLang ? languageTarget(audioLang) : null;
  if (setting && !(setting.hideWithSameAudio && heard?.lang === setting.target.lang)) {
    const pick = pickByLanguage(list.filter(option => !option.isForced), setting.target)
      ?? pickByLanguage(list, setting.target);
    if (pick) return { index: pick.index, source: 'setting' };
  }
  return { index: chooseSubtitleIndex(list, null, forcedLang), source: 'default' };
}
