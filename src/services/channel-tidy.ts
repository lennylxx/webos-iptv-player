// Built-in suggestions that tidy a channel list: clean names, hide duplicate
// streams of one channel, and move channels out of catch-all groups. Pure:
// the caller supplies the channels and applies what the viewer accepts.

import { statedGenre } from '../utils/group-genre';
import type { Genre } from '../utils/group-genre-lexicon';
import { LANGUAGE_CODES } from './subtitle-search/title-cleanup';
import { foldNonAsciiSearchText, splitLetterNumberPlusTokens } from '../utils/unicode-text';
import type { ProgramGenre } from './program-genre-ai';

export interface TidyChannel {
  key: string;
  // The name the list shows now.
  name: string;
  // The effective group's label.
  group: string;
  tvgId: string;
  tvgShift: number;
  // Every group the source lists the channel in ("General;News").
  sourceGroups?: string[];
  // The playlist the channel comes from: channels of two playlists are never
  // one channel's duplicates.
  playlist: string;
}

// A source group the channel is listed in too, a country, or a genre.
export type TidyGroupTarget = { group: string } | { country: string } | { genre: ProgramGenre };

export type TidySuggestion =
  | { kind: 'rename'; key: string; name: string }
  | { kind: 'hide'; key: string; keeper: string }
  | { kind: 'group'; key: string; target: TidyGroupTarget };

export interface NameParts {
  // The name without tags, decorations, quality, or backup marks.
  core: string;
  // The same, keeping a leading country tag as written.
  withCountry: string;
  // A country or language tag the name carries, in capitals; '' when none.
  country: string;
  // 4 for UHD, 3 FHD, 2 HD, 1 when the name doesn't say, 0 SD.
  quality: number;
  backup: boolean;
  // A note says the stream is geo-blocked or not always on.
  limited: boolean;
}

const COUNTRIES = LANGUAGE_CODES.filter(code => code !== 'MULTI');
const COUNTRY_SET = new Set(COUNTRIES);
const QUALITY: Record<string, number> = { '8K': 4, '4K': 4, UHD: 4, FHD: 3, HD: 2, SD: 0 };
// "1080p", "576i", "1440p".
const RESOLUTION = /^(\d{3,4})[PI]$/;
// Stream details a name carries that say nothing about the channel.
const DETAILS = new Set(['HEVC', 'H265', 'H.265', 'H264', 'H.264', 'AVC', 'HDR', 'RAW', '25FPS', '50FPS', '60FPS']);
const BRACKET_ONLY = new Set(['VIP', 'NEW', 'LIVE', 'TV']);
const BACKUP = /^(?:backup|bkp|reserve)\d*$/i;
// "(alt)", "(B)", "(2)": a backup only inside brackets.
const BRACKET_BACKUP = /^(?:alt\d*|b|[1-9])$/i;
const LIMITED_NOTE = /geo.?block|24\s*\/\s*7/i;
// Trailing bracketed notes that stay with the name: "(France)", "[Not 24/7]".
const TRAILING_NOTES = /(?:\s*[[(][^[\]()]*[\])])+\s*$/;
const SUPERSCRIPTS: Record<string, string> = {
  'ᴴ': 'H', 'ᴰ': 'D', 'ᶠ': 'F', 'ᵁ': 'U', 'ˢ': 'S', 'ᴷ': 'K', 'ᴿ': 'R', 'ᴬ': 'A', 'ᵂ': 'W', 'ᵖ': 'P',
  '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
};
const SUPERSCRIPT_RUN = /[ᴴᴰᶠᵁˢᴷᴿᴬᵂᵖ⁰¹²³⁴⁵⁶⁷⁸⁹]+/g;
// Decorations providers put around names; never letters or digits.
// A leading pipe may open a tag ("|UK| Name"), so only a trailing one goes.
const DECORATION = /^[\s★☆●○◉◆◇■□▶►▸•·#*=~_:\-–—»«]+|[\s★☆●○◉◆◇■□▶►▸•·#*=~_|:\-–—»«]+$/g;
// Emoji and regional-indicator flags, as UTF-16 surrogate pairs (no u flag on Chromium 53).
const EMOJI = /\ud83c[\udde6-\uddff]\ud83c[\udde6-\uddff]|[\ud83c-\ud83e][\udc00-\udfff]|[\u2600-\u27bf]\ufe0f?/g;
const FLAG = /^\s*\ud83c([\udde6-\uddff])\ud83c([\udde6-\uddff])/;
const BRACKETED = /[[(|]\s*([^[\]()|]{1,24}?)\s*[\])|]/g;
const LEADING_BRACKET = /^\s*[[(|]\s*([^[\]()|]{1,24}?)\s*[\])|]\s*/;
// "UK: Name", "UK | Name", "UK - Name": a bare code counts only in capitals.
const LEADING_BARE = new RegExp(`^\\s*(${COUNTRIES.join('|')})\\s*[:|\\-–]\\s+`);
const GENERIC_GROUPS = new Set([
  '', 'uncategorized', 'uncategorised', 'undefined', 'other', 'others', 'misc', 'miscellaneous', 'general',
  'nogroup', 'none', 'unknown', 'default', 'channels', 'allchannels', 'tv', 'livetv', 'sonstige', 'andere',
  'divers', 'autres', 'otros', 'otro', 'altri', 'altro', 'inne', 'outros', 'diger', 'другие', 'прочее', 'інші',
  '其他', '未分类',
]);
// Icon genres a group of channels is worth naming after, as the guide's genres.
const GROUP_GENRES: Partial<Record<Genre, ProgramGenre>> = {
  kids: 'kids', sports: 'sports', business: 'business', news: 'news', weather: 'news', music: 'music',
  cooking: 'cooking', shopping: 'shopping', documentary: 'documentary', religion: 'religion', movies: 'movies',
  classic: 'movies', series: 'series', culture: 'culture', lifestyle: 'lifestyle', entertainment: 'entertainment',
  gaming: 'entertainment',
};

function unsuperscript(text: string): string {
  return text.replace(SUPERSCRIPT_RUN, run => ` ${run.split('').map(c => SUPERSCRIPTS[c] ?? '').join('')} `)
    .replace(/[\uff01-\uff5e]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ');
}

function qualityOf(word: string): number | undefined {
  const upper = word.toUpperCase();
  if (QUALITY[upper] !== undefined) return QUALITY[upper];
  const resolution = RESOLUTION.exec(upper);
  if (!resolution) return undefined;
  const lines = Number(resolution[1]);
  return lines >= 2000 ? 4 : lines >= 1000 ? 3 : lines >= 700 ? 2 : 0;
}

type TagKind = 'country' | 'quality' | 'detail' | 'backup' | 'bracket';

function tagKind(word: string, bracketed: boolean): TagKind | null {
  const upper = word.toUpperCase();
  if (qualityOf(word) !== undefined && (bracketed || word === upper || /^\d/.test(word))) return 'quality';
  if (DETAILS.has(upper) && (bracketed || word === upper || /^\d/.test(word))) return 'detail';
  if (BACKUP.test(word) || (bracketed && BRACKET_BACKUP.test(word))) return 'backup';
  if (bracketed && COUNTRY_SET.has(upper)) return 'country';
  if (bracketed && BRACKET_ONLY.has(upper)) return 'bracket';
  return null;
}

function tagWords(inner: string): string[] {
  return inner.split(/[\s,/+_-]+/).filter(Boolean);
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').replace(DECORATION, '').replace(/\s+/g, ' ').trim();
}

/** Splits a channel name into what it names and the tags around it. */
export function nameParts(name: string): NameParts {
  let quality = 1;
  let backup = false;
  let country = '';
  let countryPrefix = '';
  const note = (word: string, kind: TagKind): void => {
    const upper = word.toUpperCase();
    const value = qualityOf(word) ?? 1;
    if (kind === 'quality') quality = quality === 1 ? value : Math.max(quality, value);
    else if (kind === 'backup') backup = true;
    else if (kind === 'country' && !country) country = upper;
  };
  const flag = FLAG.exec(name);
  if (flag) {
    const letter = (unit: string): string => String.fromCharCode(unit.charCodeAt(0) - 0xdde6 + 65);
    country = letter(flag[1]) + letter(flag[2]);
    if (country === 'GB') country = 'UK';
  }
  let text = unsuperscript(name.replace(EMOJI, ' '));
  text = collapse(text);
  // Leading tags: "|UK| [FHD] Name", "UK: Name".
  for (let i = 0; i < 3; i++) {
    const bracket = LEADING_BRACKET.exec(text);
    if (bracket && bracket[0].length < text.length) {
      const words = tagWords(bracket[1]);
      const kinds = words.map(word => tagKind(word, true));
      if (words.length && kinds.every(kind => kind !== null)) {
        if (kinds.indexOf('country') >= 0 && !countryPrefix) countryPrefix = bracket[0];
        words.forEach((word, index) => note(word, kinds[index] as TagKind));
        text = collapse(text.slice(bracket[0].length));
        continue;
      }
    }
    const bare = LEADING_BARE.exec(text);
    if (bare && bare[0].length < text.length) {
      if (!country) country = bare[1];
      if (!countryPrefix) countryPrefix = bare[0];
      text = collapse(text.slice(bare[0].length));
      continue;
    }
    break;
  }
  // A bracket of tags anywhere: "Name (FHD)", "Name [UK HD]".
  text = text.replace(BRACKETED, (whole, inner: string) => {
    const words = tagWords(inner);
    const kinds = words.map(word => tagKind(word, true));
    if (!words.length || kinds.some(kind => kind === null)) return whole;
    words.forEach((word, index) => note(word, kinds[index] as TagKind));
    return ' ';
  });
  // Trailing tags, before any notes: "Name HD", "Name FHD HEVC [Geo-blocked]".
  text = collapse(text);
  const notes = TRAILING_NOTES.exec(text);
  const suffix = notes && notes.index > 0 ? notes[0].trim() : '';
  if (suffix) text = text.slice(0, notes!.index);
  const limited = LIMITED_NOTE.test(suffix);
  const words = collapse(text).split(' ');
  while (words.length > 1) {
    const last = words[words.length - 1];
    const kind = tagKind(last, false);
    if (kind) {
      note(last, kind);
      words.pop();
      continue;
    }
    if (/^\d+$/.test(last) && words.length > 2 && BACKUP.test(words[words.length - 2])) {
      backup = true;
      words.splice(words.length - 2, 2);
      continue;
    }
    // "Name UK": a trailing code in capitals names the country.
    if (COUNTRY_SET.has(last) && words.length > 1 && !country) {
      country = last;
      words.pop();
      continue;
    }
    break;
  }
  const bare = collapse(words.join(' ')).replace(/^\|\s*/, '');
  const core = (bare ? (suffix ? `${bare} ${suffix}` : bare) : '') || collapse(name) || name.trim();
  return {
    core,
    withCountry: countryPrefix ? `${countryPrefix.trim()} ${core}` : core,
    country,
    quality,
    backup,
    limited,
  };
}

function fold(text: string): string {
  const lower = /^[\x00-\x7f]*$/.test(text) ? text.toLowerCase() : foldNonAsciiSearchText(text);
  return splitLetterNumberPlusTokens(lower).join(' ');
}

/** Whether a group is a catch-all a channel is worth moving out of. */
export function isGenericGroup(group: string): boolean {
  return GENERIC_GROUPS.has(fold(group).replace(/ /g, ''));
}

/** The guide genre a name states plainly; null when it says none, or says adult. */
export function channelGenre(name: string): ProgramGenre | null {
  const genre = statedGenre(name);
  return genre ? GROUP_GENRES[genre] ?? null : null;
}

/**
 * Of existing groups, the key of the first whose name states the genre, in
 * whatever language it is written; null when none does.
 */
export function genreGroupKey(
  genre: ProgramGenre,
  groups: readonly { key: string; label: string }[],
): string | null {
  for (const group of groups) if (channelGenre(group.label) === genre) return group.key;
  return null;
}

function groupHasCountry(group: string, country: string): boolean {
  const tokens = fold(group).split(' ');
  return tokens.indexOf(country.toLowerCase()) >= 0;
}

// Which channel of a set of the same channel stays: the best quality, then a
// main stream over a backup, then one always on, then the first in the list.
function keeperOf(members: number[], parts: NameParts[]): number {
  const rank = (part: NameParts): number => part.quality * 4 + (part.backup ? 0 : 2) + (part.limited ? 0 : 1);
  let best = members[0];
  for (const index of members) if (rank(parts[index]) > rank(parts[best])) best = index;
  return best;
}

/** Of names of one channel, the index of the one to keep. */
export function keeperIndex(names: readonly string[]): number {
  const parts = names.map(nameParts);
  return names.length ? keeperOf(names.map((_name, index) => index), parts) : -1;
}

// Feeds of one channel that differ only in quality ("Alpha.uk@HD", "Alpha.uk@SD").
const QUALITY_FEED = /^(?:sd|hd|fhd|uhd|4k)?$/i;

interface GuideId {
  // The id without a quality feed, in lower case; '' when none.
  key: string;
  // The country an id like "Alpha.uk" ends in, in capitals.
  country: string;
}

function guideId(channel: TidyChannel): GuideId {
  const id = channel.tvgId.trim();
  if (!id || id.toLowerCase() === 'null') return { key: '', country: '' };
  const at = id.indexOf('@');
  const base = at >= 0 ? id.slice(0, at) : id;
  const feed = at >= 0 ? id.slice(at + 1) : '';
  const country = /\.([a-z]{2})$/i.exec(base)?.[1].toUpperCase() ?? '';
  return {
    key: `${base.toLowerCase()}${QUALITY_FEED.test(feed) ? '' : `@${feed.toLowerCase()}`}|${channel.tvgShift}|${channel.playlist}`,
    country: country === 'GB' ? 'UK' : country,
  };
}

// The words of a name as one string, keeping "+" so "Alpha +1" stays apart.
function nameKey(core: string): string {
  return fold(core).replace(/ /g, '');
}

/** The names a list shows, so a rename never makes two channels look alike. */
export class NameOccupancy {
  private readonly counts = new Map<string, number>();

  add(name: string, delta = 1): void {
    const key = nameKey(name);
    this.counts.set(key, (this.counts.get(key) ?? 0) + delta);
  }

  /** Whether a channel now named `current` may take `name`. */
  free(name: string, current: string): boolean {
    return nameKey(name) === nameKey(current) || !this.counts.get(nameKey(name));
  }

  rename(from: string, to: string): void {
    this.add(from, -1);
    this.add(to, 1);
  }
}

// Joins the channels of one name, and a name to the longer one it shortens. A
// name that several longer ones extend, as "Alpha" beside "Alpha North" and
// "Alpha South", could be any of them, so it joins none.
function joinNames(
  members: readonly number[],
  nameOf: (index: number) => string,
  union: (a: number, b: number) => void,
): void {
  const byName = new Map<string, number>();
  for (const index of members) {
    const first = byName.get(nameOf(index));
    if (first === undefined) byName.set(nameOf(index), index);
    else union(first, index);
  }
  // In reverse order a name follows all that extend it, so the last two names
  // that nothing extends tell whether it has one longer name or several.
  let full = '';
  let otherFull = '';
  for (const name of Array.from(byName.keys()).sort().reverse()) {
    if (full.indexOf(name) !== 0) {
      otherFull = full;
      full = name;
    } else if (otherFull.indexOf(name) !== 0) union(byName.get(name)!, byName.get(full)!);
  }
}

/**
 * The built-in suggestions for a channel list, in list order: a duplicate is
 * hidden and gets nothing else; the others may be renamed and regrouped.
 */
export function planTidy(channels: readonly TidyChannel[]): TidySuggestion[] {
  const parts = channels.map(channel => nameParts(channel.name));
  const ids = channels.map(guideId);
  const countryOf = (index: number): string => parts[index].country || ids[index].country;
  const countries = new Set<string>();
  parts.forEach(part => { if (part.country) countries.add(part.country); });

  const parent = channels.map((_channel, index) => index);
  const root = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  };
  const union = (a: number, b: number): void => {
    const ra = root(a);
    const rb = root(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };

  // One name in one country is one channel, unless their guide ids disagree.
  const byName = new Map<string, number[]>();
  channels.forEach((_channel, index) => {
    const key = nameKey(parts[index].core);
    if (!key) return;
    const bucket = `${channels[index].playlist}|${countryOf(index)}|${key}`;
    const members = byName.get(bucket);
    if (members) members.push(index);
    else byName.set(bucket, [index]);
  });
  byName.forEach((members) => {
    if (members.length < 2) return;
    const keys = new Set<string>();
    members.forEach(index => { if (ids[index].key) keys.add(ids[index].key); });
    if (keys.size <= 1) {
      members.forEach(index => union(members[0], index));
      return;
    }
    const firstById = new Map<string, number>();
    members.forEach((index) => {
      const key = ids[index].key;
      if (!key) return;
      const first = firstById.get(key);
      if (first === undefined) firstById.set(key, index);
      else union(first, index);
    });
  });
  // One guide id is one channel, unless its names part ways: a timeshift or a
  // region ("Alpha +1", "Alpha One North" and "Alpha One South") stays apart.
  const byId = new Map<string, number[]>();
  channels.forEach((_channel, index) => {
    const key = ids[index].key;
    if (!key || /\+\s*\d/.test(parts[index].core)) return;
    const members = byId.get(key);
    if (members) members.push(index);
    else byId.set(key, [index]);
  });
  byId.forEach((members) => {
    if (members.length > 1) joinNames(members, index => nameKey(parts[index].core), union);
  });

  const sets = new Map<number, number[]>();
  channels.forEach((_channel, index) => {
    const r = root(index);
    const members = sets.get(r);
    if (members) members.push(index);
    else sets.set(r, [index]);
  });
  const hiddenBy = new Map<number, number>();
  sets.forEach((members) => {
    if (members.length < 2) return;
    const keeper = keeperOf(members, parts);
    for (const index of members) if (index !== keeper) hiddenBy.set(index, keeper);
  });

  // The names left on screen, so a cleanup never makes two channels look alike.
  const shown = new NameOccupancy();
  channels.forEach((channel, index) => { if (!hiddenBy.has(index)) shown.add(channel.name); });

  const suggestions: TidySuggestion[] = [];
  channels.forEach((channel, index) => {
    const keeper = hiddenBy.get(index);
    if (keeper !== undefined) {
      suggestions.push({ kind: 'hide', key: channel.key, keeper: channels[keeper].key });
      return;
    }
    const part = parts[index];
    let target: TidyGroupTarget | null = null;
    if (isGenericGroup(channel.group)) {
      const listed = (channel.sourceGroups ?? []).filter(group => !isGenericGroup(group))[0];
      if (listed) target = { group: listed };
      else if (part.country && countries.size > 1) target = { country: part.country };
      else {
        const genre = channelGenre(part.core);
        if (genre) target = { genre };
      }
    }
    // A country tag says something only while channels of several countries mix.
    const dropCountry = !part.country || countries.size === 1 || groupHasCountry(channel.group, part.country)
      || (!!target && 'country' in target);
    const current = channel.name.trim();
    let name = dropCountry ? part.core : part.withCountry;
    if (!shown.free(name, current)) name = part.withCountry;
    if (name !== current && shown.free(name, current)) {
      shown.rename(current, name);
      suggestions.push({ kind: 'rename', key: channel.key, name });
    }
    if (target) suggestions.push({ kind: 'group', key: channel.key, target });
  });
  return suggestions;
}

/** Folded letters and digits, for comparing what two names spell. */
export function spelled(text: string): string {
  return fold(text).replace(/[ +]/g, '');
}

/**
 * Whether a cleaned name only drops parts of the original: its letters and
 * digits appear in it in order, and it keeps every standalone number ("+1",
 * "24"), so a model's cleanup can't invent or reword a name.
 */
export function isSafeCleanup(original: string, cleaned: string): boolean {
  const from = spelled(original);
  const to = spelled(cleaned);
  if (to.length < 2 || to === from) return false;
  let at = 0;
  for (let i = 0; i < to.length && at <= from.length; i++) {
    at = from.indexOf(to.charAt(i), at);
    if (at < 0) return false;
    at++;
  }
  const kept = ` ${fold(cleaned)} `;
  const numbers = fold(unsuperscript(original)).split(' ').filter(token => /^\+?\d+$/.test(token)
    && QUALITY[`${token}P`] === undefined);
  return numbers.every(number => kept.indexOf(` ${number} `) >= 0);
}
