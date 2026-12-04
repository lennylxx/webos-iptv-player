import {
  EN_MESSAGES,
  type MessageCatalog,
  type MessageKey,
  type PluralCategory,
  type PluralMessage,
  type PluralMessageKey,
  type TextMessageKey,
} from './en';
import { DE_MESSAGES } from './de';
import { ES_MESSAGES } from './es';
import { FR_MESSAGES } from './fr';
import { HE_MESSAGES } from './he';
import { IT_MESSAGES } from './it';
import { PL_MESSAGES } from './pl';
import { PT_BR_MESSAGES } from './pt-BR';
import { pseudoLocalize } from './pseudo';
import { RU_MESSAGES } from './ru';
import { TR_MESSAGES } from './tr';
import { UK_MESSAGES } from './uk';
import { ZH_CN_MESSAGES } from './zh-CN';
import { DEFAULT_LOCALE, isRtlLocale, isSupportedLocale, LOCALES, matchLocale, type SupportedLocale } from '../../shared/locales';
import { applyDirection } from './direction';

export type { MessageKey, PluralMessageKey, TextMessageKey } from './en';
type Messages = Readonly<MessageCatalog>;
type Params = Record<string, string | number>;

const MESSAGES = {
  en: EN_MESSAGES,
  de: DE_MESSAGES,
  es: ES_MESSAGES,
  fr: FR_MESSAGES,
  he: HE_MESSAGES,
  it: IT_MESSAGES,
  pl: PL_MESSAGES,
  'pt-BR': PT_BR_MESSAGES,
  ru: RU_MESSAGES,
  tr: TR_MESSAGES,
  uk: UK_MESSAGES,
  'zh-CN': ZH_CN_MESSAGES,
} as const satisfies Record<SupportedLocale, Messages>;

export { DEFAULT_LOCALE, type SupportedLocale };
export type LocalePreference = 'system' | SupportedLocale;

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === 'system' || isSupportedLocale(value);
}

export function localeOptions(): { value: SupportedLocale; label: string }[] {
  return (Object.keys(LOCALES) as SupportedLocale[])
    .map(value => ({ value, label: LOCALES[value].displayName }));
}

let currentLocale: SupportedLocale = DEFAULT_LOCALE;

function pseudoLocaleRequested(): boolean {
  return typeof location !== 'undefined' && /(?:^|[?&])pseudo=1(?:&|$)/.test(location.search);
}

export function resolveLocale(
  preference: LocalePreference,
  browserLanguage = typeof navigator === 'undefined' ? DEFAULT_LOCALE : navigator.language,
): SupportedLocale {
  if (preference !== 'system') return preference;
  return matchLocale(browserLanguage) || DEFAULT_LOCALE;
}

export function setLocale(locale: SupportedLocale): void {
  currentLocale = locale;
  if (typeof document !== 'undefined') {
    const pseudo = __ENABLE_PSEUDO_LOCALE__ && pseudoLocaleRequested();
    document.documentElement.lang = pseudo ? 'en-XA' : locale;
    applyDirection(!pseudo && isRtlLocale(locale));
  }
}

export function initLocale(preference: LocalePreference): void {
  setLocale(resolveLocale(preference));
}

export function isRtl(): boolean {
  return isRtlLocale(currentLocale);
}

export function getLocale(): SupportedLocale {
  return currentLocale;
}

export function formatNumber(
  value: number,
  options?: Intl.NumberFormatOptions,
): string {
  const locale = __ENABLE_PSEUDO_LOCALE__ && pseudoLocaleRequested()
    ? DEFAULT_LOCALE
    : currentLocale;
  return new Intl.NumberFormat(locale, options).format(value);
}

export function t(key: TextMessageKey, params?: Params): string {
  let message = MESSAGES[currentLocale][key] as string;
  if (__ENABLE_PSEUDO_LOCALE__ && pseudoLocaleRequested()) {
    message = pseudoLocalize(EN_MESSAGES[key]);
  }
  if (!params) return message;
  return interpolate(message, params);
}

export function tp(key: PluralMessageKey, count: number, params?: Params): string {
  const pseudo = __ENABLE_PSEUDO_LOCALE__ && pseudoLocaleRequested();
  const locale = pseudo ? DEFAULT_LOCALE : currentLocale;
  const forms = MESSAGES[locale][key] as PluralMessage;
  const category = new Intl.PluralRules(locale).select(count);
  const message = forms[category] ?? forms.other;
  return interpolate(pseudo ? pseudoLocalize(message) : message, { ...params, count });
}

function interpolate(message: string, params: Params): string {
  return message.replace(/\{([A-Za-z0-9_]+)\}/g, (token, name: string) =>
    params[name] === undefined ? token : String(params[name]));
}

function placeholders(message: string): string[] {
  const names: string[] = [];
  const pattern = /\{([A-Za-z0-9_]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(message)) !== null) names.push(match[1]);
  return names.sort();
}

export function validateTranslations(): string[] {
  const errors: string[] = [];
  const keys = Object.keys(EN_MESSAGES) as MessageKey[];
  for (const locale of Object.keys(LOCALES) as SupportedLocale[]) {
    const messages: Messages = MESSAGES[locale];
    for (const key of keys) {
      const source = EN_MESSAGES[key];
      const value = messages[key];
      if (typeof source === 'string') {
        const message = value as string;
        if (!message.trim()) {
          errors.push(`${locale}:${key} is empty`);
          continue;
        }
        const expected = placeholders(source).join(',');
        const actual = placeholders(message).join(',');
        if (actual !== expected) {
          errors.push(`${locale}:${key} placeholders [${actual}] do not match [${expected}]`);
        }
      } else {
        const forms = value as PluralMessage;
        const expected = placeholders(source.other).join(',');
        for (const category of Object.keys(forms) as PluralCategory[]) {
          const message = forms[category];
          if (!message) continue;
          if (!message.trim()) errors.push(`${locale}:${key}:${category} is empty`);
          const actual = placeholders(message).join(',');
          if (actual !== expected) {
            errors.push(`${locale}:${key}:${category} placeholders [${actual}] do not match [${expected}]`);
          }
        }
      }
    }
  }
  return errors;
}
