import ISO6391 from 'iso-639-1';
import { findSubtitleLanguage } from '../../../shared/subtitle-languages';
import { languageKey, subtitleTag } from '../../utils/subtitle-tracks';
import type { OnlineSubtitleResult } from './types';

type Languages = Pick<OnlineSubtitleResult, 'language' | 'languages'>;

function tags(languages: string[]): Languages {
  const result: Languages = { language: languages[0] || '' };
  if (languages.length > 1) result.languages = languages;
  return result;
}

function standard(code: string): string {
  const tag = subtitleTag(ISO6391.getCode(code) || code);
  return findSubtitleLanguage(tag)?.code ?? tag;
}

const openSubtitles: Record<string, string> = {
  at: 'ast', 'az-az': 'az', 'az-zb': 'azb', 'zh-ca': 'yue', ze: 'zh', pr: 'prs', ex: 'ext',
  ma: 'mni', me: 'cnr', pm: 'pt-MZ', sx: 'sat', sp: 'es-ES', ea: 'es-419',
  sy: 'syr', 'tm-td': 'tet', tp: 'tok',
};

export function openSubtitlesLanguages(raw: string): Languages {
  const code = raw.trim().toLowerCase().replace(/_/g, '-');
  return { language: Object.prototype.hasOwnProperty.call(openSubtitles, code) ? openSubtitles[code] : standard(code) };
}

export function subdlLanguages(raw: string): Languages {
  const code = raw.trim().toUpperCase();
  if (code === 'BR_PT') return { language: 'pt-BR' };
  if (code === 'ZH_BG') return { language: 'zh-TW' };
  if (code === 'JW') return { language: 'jv' };
  // Only these suffixes denote a second language, not a region or script.
  if (/^(BG_EN|NL_EN|EN_DE|HU_EN)$/.test(code)) return tags(code.toLowerCase().split('_'));
  return { language: standard(code) };
}

const assrt: Array<[string, string, string]> = [
  ['langchs', '简', 'zh-CN'], ['langcht', '繁', 'zh-TW'], ['langeng', '英', 'en'],
  ['langfra', '法', 'fr'], ['langesp', '西', 'es'], ['langjap', '日', 'ja'], ['langkor', '韩', 'ko'],
];

export interface AssrtLanguage {
  langlist?: Record<string, unknown>;
  desc?: string;
}

export function assrtLanguages(lang: AssrtLanguage | undefined): Languages {
  const flags = lang?.langlist;
  const desc = String(lang?.desc ?? '');
  const marked = assrt.filter(([flag]) => flags?.[flag] === true);
  const entries = marked.length || flags?.langoth === true ? marked : assrt.filter(([, label]) => desc.includes(label));
  return tags(entries.map(entry => entry[2]));
}

export function preferredResults(results: OnlineSubtitleResult[], preferred: string): OnlineSubtitleResult[] {
  if (!preferred) return results;
  const target = preferred.toLowerCase();
  const base = languageKey(target);
  const specific = target.includes('-');
  const matches: OnlineSubtitleResult[] = [];
  const generic: OnlineSubtitleResult[] = [];
  for (const row of results) {
    const languages = row.languages || [row.language];
    const exact = languages.find(code => specific ? code.toLowerCase() === target : languageKey(code) === base);
    const language = exact || (specific && languages.find(code => code.toLowerCase() === base));
    // Download and remember the matching language even if it was listed second.
    if (language) (exact ? matches : generic).push(language === row.language ? row : { ...row, language });
  }
  return matches.length ? matches : generic;
}
