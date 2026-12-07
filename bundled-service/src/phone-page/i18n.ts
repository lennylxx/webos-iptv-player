// The page's strings in every language, and the one shown.
import en from './messages/en.json';
import de from './messages/de.json';
import es from './messages/es.json';
import fr from './messages/fr.json';
import he from './messages/he.json';
import it from './messages/it.json';
import pl from './messages/pl.json';
import ptBR from './messages/pt-BR.json';
import ru from './messages/ru.json';
import tr_ from './messages/tr.json';
import uk from './messages/uk.json';
import zhCN from './messages/zh-CN.json';
import { DEFAULT_LOCALE, isSupportedLocale, LOCALES, matchLocale, type SupportedLocale } from '../shared/locales';

type Text = typeof en;
type Catalog = Record<string, string | Record<string, string>>;

const MESSAGES = {
  en, de, es, fr, he, it, pl, 'pt-BR': ptBR, ru, tr: tr_, uk, 'zh-CN': zhCN,
} satisfies Record<SupportedLocale, Catalog>;

export type Locale = SupportedLocale;
export type MessageKey = { [K in keyof Text]: Text[K] extends string ? K : never }[keyof Text];
export type PluralKey = { [K in keyof Text]: Text[K] extends string ? never : K }[keyof Text];

const LOCALE_COOKIE = 'iptv_setup_locale';

export const LOCALE_CODES: Record<Locale, string> = {
  en: 'EN',
  de: 'DE',
  es: 'ES',
  fr: 'FR',
  he: 'HE',
  it: 'IT',
  pl: 'PL',
  'pt-BR': 'PT',
  ru: 'RU',
  tr: 'TR',
  uk: 'UK',
  'zh-CN': 'ZH',
};

export function localeName(value: Locale): string {
  return LOCALES[value].displayName;
}

export function isLocale(value: string): value is Locale {
  return isSupportedLocale(value);
}

function savedLocale(): Locale | '' {
  for (const cookie of document.cookie ? document.cookie.split(';') : []) {
    const parts = cookie.trim().split('=');
    if (parts.shift() !== LOCALE_COOKIE) continue;
    const value = decodeURIComponent(parts.join('='));
    if (isLocale(value)) return value;
  }
  return '';
}

function resolveLocale(): Locale {
  const saved = savedLocale();
  if (saved) return saved;
  const languages = navigator.languages && navigator.languages.length
    ? navigator.languages
    : [navigator.language || DEFAULT_LOCALE];
  for (const language of languages) {
    const match = matchLocale(String(language));
    if (match) return match;
  }
  return DEFAULT_LOCALE;
}

let current: Locale = resolveLocale();

export function locale(): Locale {
  return current;
}

export function setLocale(value: Locale): void {
  current = value;
  document.cookie = `${LOCALE_COOKIE}=${encodeURIComponent(value)}; Path=/; Max-Age=31536000; SameSite=Lax`;
}

function text(): Catalog {
  return MESSAGES[current];
}

export function tr(key: MessageKey, params?: Record<string, string | number>): string {
  const message = text()[key];
  if (typeof message !== 'string') throw new Error(`Missing setup message: ${current}:${key}`);
  if (!params) return message;
  return message.replace(/\{([A-Za-z0-9_]+)\}/g, (token, name: string) =>
    params[name] === undefined ? token : String(params[name]));
}

export function trPlural(key: PluralKey, count: number): string {
  const forms = text()[key] as Record<string, string>;
  const category = new Intl.PluralRules(current).select(count);
  return (forms[category] || forms.other).replace('{count}', String(count));
}
