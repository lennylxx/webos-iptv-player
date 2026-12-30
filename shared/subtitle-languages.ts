import { LOCALES } from './locales';

// The three providers' selectable languages, in English name order.
const groups: ReadonlyArray<readonly [code: string, english: string, native: string]> = [
  ['ab', 'Abkhazian', 'аҧсуа бызшәа'],
  ['af', 'Afrikaans', 'Afrikaans'],
  ['sq', 'Albanian', 'Shqip'],
  ['am', 'Amharic', 'አማርኛ'],
  ['ar', 'Arabic', 'العربية'],
  ['an', 'Aragonese', 'aragonés'],
  ['hy', 'Armenian', 'Հայերեն'],
  ['as', 'Assamese', 'অসমীয়া'],
  ['ast', 'Asturian', 'Asturianu'],
  ['az', 'Azerbaijani', 'azərbaycan dili'],
  ['bn', 'Bangla', 'বাংলা'],
  ['eu', 'Basque', 'euskara'],
  ['be', 'Belarusian', 'беларуская мова'],
  ['bs', 'Bosnian', 'bosanski jezik'],
  ['pt-BR', 'Brazilian Portuguese', LOCALES['pt-BR'].displayName],
  ['br', 'Breton', 'brezhoneg'],
  ['bg', 'Bulgarian', 'български език'],
  ['my', 'Burmese', 'ဗမာစာ'],
  ['fr-CA', 'Canadian French', 'Français (Canada)'],
  ['yue', 'Cantonese', '粵語'],
  ['ca', 'Catalan', 'Català'],
  ['hr', 'Croatian', 'Hrvatski'],
  ['cs', 'Czech', 'čeština'],
  ['da', 'Danish', 'Dansk'],
  ['prs', 'Dari', 'دری'],
  ['nl', 'Dutch', 'Nederlands'],
  ['en', 'English', LOCALES.en.displayName],
  ['eo', 'Esperanto', 'Esperanto'],
  ['et', 'Estonian', 'eesti'],
  ['pt-PT', 'European Portuguese', 'Português (Portugal)'],
  ['es-ES', 'European Spanish', 'Español (España)'],
  ['ext', 'Extremaduran', 'Estremeñu'],
  ['tl', 'Filipino', 'Wikang Tagalog'],
  ['fi', 'Finnish', 'suomi'],
  ['fr', 'French', LOCALES.fr.displayName],
  ['gl', 'Galician', 'galego'],
  ['ka', 'Georgian', 'ქართული'],
  ['de', 'German', LOCALES.de.displayName],
  ['el', 'Greek', 'Ελληνικά'],
  ['he', 'Hebrew', 'עברית'],
  ['hi', 'Hindi', 'हिन्दी'],
  ['hu', 'Hungarian', 'magyar'],
  ['is', 'Icelandic', 'Íslenska'],
  ['ig', 'Igbo', 'Asụsụ Igbo'],
  ['id', 'Indonesian', 'Bahasa Indonesia'],
  ['ia', 'Interlingua', 'Interlingua'],
  ['ga', 'Irish', 'Gaeilge'],
  ['it', 'Italian', LOCALES.it.displayName],
  ['ja', 'Japanese', '日本語'],
  ['jv', 'Javanese', 'basa Jawa'],
  ['kl', 'Kalaallisut', 'kalaallisut'],
  ['kn', 'Kannada', 'ಕನ್ನಡ'],
  ['kk', 'Kazakh', 'қазақ тілі'],
  ['km', 'Khmer', 'ខេមរភាសា'],
  ['ko', 'Korean', '한국어'],
  ['ku', 'Kurdish', 'Kurdî'],
  ['es-419', 'Latin American Spanish', 'Español (Latinoamérica)'],
  ['lv', 'Latvian', 'latviešu valoda'],
  ['lt', 'Lithuanian', 'lietuvių kalba'],
  ['lb', 'Luxembourgish', 'Lëtzebuergesch'],
  ['mk', 'Macedonian', 'македонски јазик'],
  ['ms', 'Malay', 'Bahasa Melayu'],
  ['ml', 'Malayalam', 'മലയാളം'],
  ['mni', 'Manipuri', 'মৈতৈলোন্'],
  ['mr', 'Marathi', 'मराठी'],
  ['mn', 'Mongolian', 'Монгол хэл'],
  ['cnr', 'Montenegrin', 'Crnogorski'],
  ['pt-MZ', 'Mozambican Portuguese', 'Português (Moçambique)'],
  ['nv', 'Navajo', 'Diné bizaad'],
  ['ne', 'Nepali', 'नेपाली'],
  ['se', 'Northern Sami', 'Davvisámegiella'],
  ['no', 'Norwegian', 'Norsk'],
  ['oc', 'Occitan', 'occitan'],
  ['or', 'Odia', 'ଓଡ଼ିଆ'],
  ['ps', 'Pashto', 'پښتو'],
  ['fa', 'Persian', 'فارسی'],
  ['pl', 'Polish', LOCALES.pl.displayName],
  ['pt', 'Portuguese', 'Português'],
  ['ro', 'Romanian', 'Română'],
  ['ru', 'Russian', LOCALES.ru.displayName],
  ['sat', 'Santali', 'ᱥᱟᱱᱛᱟᱲᱤ'],
  ['gd', 'Scottish Gaelic', 'Gàidhlig'],
  ['sr', 'Serbian', 'српски језик'],
  ['sr-Cyrl', 'Serbian in Cyrillic script', 'Српски (ћирилица)'],
  ['zh-CN', 'Simplified Chinese', LOCALES['zh-CN'].displayName],
  ['sd', 'Sindhi', 'सिन्धी'],
  ['si', 'Sinhala', 'සිංහල'],
  ['sk', 'Slovak', 'slovenčina'],
  ['sl', 'Slovenian', 'slovenščina'],
  ['so', 'Somali', 'Soomaaliga'],
  ['azb', 'South Azerbaijani', 'تۆرکجه'],
  ['es', 'Spanish', LOCALES.es.displayName],
  ['su', 'Sundanese', 'Basa Sunda'],
  ['sw', 'Swahili', 'Kiswahili'],
  ['sv', 'Swedish', 'Svenska'],
  ['syr', 'Syriac', 'ܣܘܪܝܝܐ'],
  ['ta', 'Tamil', 'தமிழ்'],
  ['tt', 'Tatar', 'татар теле'],
  ['te', 'Telugu', 'తెలుగు'],
  ['tet', 'Tetum', 'Tetun'],
  ['th', 'Thai', 'ไทย'],
  ['tok', 'Toki Pona', 'toki pona'],
  ['zh-TW', 'Traditional Chinese', '繁體中文'],
  ['tr', 'Turkish', LOCALES.tr.displayName],
  ['tk', 'Turkmen', 'Türkmençe'],
  ['uk', 'Ukrainian', LOCALES.uk.displayName],
  ['ur', 'Urdu', 'اردو'],
  ['uz', 'Uzbek', 'Ўзбек'],
  ['vi', 'Vietnamese', 'Tiếng Việt'],
  ['cy', 'Welsh', 'Cymraeg'],
];

const presetCodes = [
  'en', 'zh-CN', 'zh-TW', 'es', 'fr', 'de', 'pt-BR', 'ru', 'ja', 'ko', 'it', 'pl', 'tr', 'uk',
];

const languages = groups.map(row => {
  const code = row[0];
  const english = row[1];
  const native = row[2];
  // Both the webOS 4 emulator and the TV lack Ol Chiki and Syriac glyphs.
  const label = code === 'sat' || code === 'syr' ? english : native;
  return { code, label, english, native, preset: presetCodes.indexOf(code) >= 0 };
});
const byCode: Record<string, typeof languages[number]> = Object.create(null);
languages.forEach(language => { byCode[language.code.toLowerCase()] = language; });

/** The audio language setting that asks for each title's original language. */
export const ORIGINAL_AUDIO = 'original';

export function findSubtitleLanguage(code: string): typeof languages[number] | undefined {
  return byCode[code.toLowerCase()];
}

export const SUBTITLE_PRESETS = presetCodes.map(code => byCode[code.toLowerCase()]);
const moreLanguages = languages.filter(language => !language.preset);

function matching(list: Array<typeof languages[number]>, query: string) {
  const needle = query.trim().toLowerCase();
  return list.filter(choice => choice.native.toLowerCase().indexOf(needle) >= 0
    || choice.english.toLowerCase().indexOf(needle) >= 0);
}

export function searchSubtitleLanguages(query: string) {
  return matching(moreLanguages, query);
}

// Audio is spoken: Chinese splits into Mandarin and Cantonese, not scripts.
const audioPresetCodes = [
  'en', 'zh', 'yue', 'es', 'fr', 'de', 'pt-BR', 'ru', 'ja', 'ko', 'it', 'pl', 'tr', 'uk',
];
const audioLanguages = languages
  .filter(language => language.code !== 'zh-CN' && language.code !== 'zh-TW')
  .concat([{ code: 'zh', label: '普通话', english: 'Mandarin', native: '普通话', preset: false }])
  .map(language => ({ ...language, preset: audioPresetCodes.indexOf(language.code) >= 0 }));
const audioByCode: Record<string, typeof languages[number]> = Object.create(null);
audioLanguages.forEach(language => { audioByCode[language.code.toLowerCase()] = language; });

export function findAudioLanguage(code: string): typeof languages[number] | undefined {
  return audioByCode[code.toLowerCase()];
}

export const AUDIO_PRESETS = audioPresetCodes.map(code => audioByCode[code.toLowerCase()]);
const moreAudioLanguages = audioLanguages.filter(language => !language.preset);

export function searchAudioLanguages(query: string) {
  return matching(moreAudioLanguages, query);
}
