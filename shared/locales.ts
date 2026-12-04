// The UI languages of the TV app and the phone page: each one's name and the
// system languages it answers to. Apart from the TV's messages, so the phone
// page bundles none of them.

interface LocaleInfo {
  displayName: string;
  // System languages this locale answers to, whole or as a prefix.
  systemExact: readonly string[];
  systemPrefixes: readonly string[];
  // Written right to left; the UI mirrors its layout.
  rtl?: boolean;
}

// English first: an unmatched system language falls through to it.
export const LOCALES = {
  en: { displayName: 'English', systemExact: [], systemPrefixes: [] },
  de: { displayName: 'Deutsch', systemExact: [], systemPrefixes: ['de'] },
  es: { displayName: 'Español', systemExact: [], systemPrefixes: ['es'] },
  fr: { displayName: 'Français', systemExact: [], systemPrefixes: ['fr'] },
  // "iw" is Hebrew's legacy code, which older Android and Java systems still report.
  he: { displayName: 'עברית', systemExact: [], systemPrefixes: ['he', 'iw'], rtl: true },
  it: { displayName: 'Italiano', systemExact: [], systemPrefixes: ['it'] },
  pl: { displayName: 'Polski', systemExact: [], systemPrefixes: ['pl'] },
  'pt-BR': { displayName: 'Português (Brasil)', systemExact: [], systemPrefixes: ['pt'] },
  ru: { displayName: 'Русский', systemExact: [], systemPrefixes: ['ru'] },
  tr: { displayName: 'Türkçe', systemExact: [], systemPrefixes: ['tr'] },
  uk: { displayName: 'Українська', systemExact: [], systemPrefixes: ['uk'] },
  'zh-CN': { displayName: '简体中文', systemExact: ['zh'], systemPrefixes: ['zh-cn', 'zh-sg', 'zh-hans'] },
} as const satisfies Record<string, LocaleInfo>;

export type SupportedLocale = keyof typeof LOCALES;
export const DEFAULT_LOCALE: SupportedLocale = 'en';

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(LOCALES, value);
}

// The locale a system language such as "pt-br" answers to, or null.
export function matchLocale(systemLanguage: string): SupportedLocale | null {
  const language = systemLanguage.toLowerCase();
  for (const locale of Object.keys(LOCALES) as SupportedLocale[]) {
    const info: LocaleInfo = LOCALES[locale];
    if (info.systemExact.some(value => language === value)
        || info.systemPrefixes.some(prefix => language === prefix || language.indexOf(`${prefix}-`) === 0)) {
      return locale;
    }
  }
  return null;
}

export function isRtlLocale(locale: SupportedLocale): boolean {
  const info: LocaleInfo = LOCALES[locale];
  return info.rtl === true;
}
