import {
  foldNonAsciiSearchText,
  isLetterOrNumber,
  splitLetterNumberParts,
  splitLetterNumberTokens,
} from './unicode-text';
import { hasScript, transliterateQuery, type SearchScript } from './transliterate';
import { CONFIG } from '../config';

// Genre words in English and the UI languages; folded once at load. Only a
// settled query tries the translations, which multiply each fuzzy pass's cost.
const SYNONYM_GROUPS: ReadonlyArray<{ english: readonly string[]; translated: readonly string[] }> = [
  {
    english: [
      'sports', 'sport', 'footy', 'football', 'soccer', 'athletics',
    ],
    translated: [
      'fußball', 'fussball', 'deportes', 'deporte', 'fútbol', 'calcio', 'esporte', 'esportes',
      'futebol', 'спорт', 'футбол', 'spor', 'futbol', '体育', '足球',
    ],
  },
  {
    english: [
      'kids', 'kid', 'children', 'child', 'cartoons', 'cartoon', 'animation', 'animated',
    ],
    translated: [
      'kinder', 'zeichentrick', 'infantil', 'niños', 'dibujos', 'enfants', 'jeunesse', 'dessins',
      'bambini', 'cartoni', 'dzieci', 'bajki', 'crianças', 'desenhos', 'детский', 'детям',
      'мультфильмы', 'мульт', 'çocuk', 'дитячий', 'дітям', 'мультфільми', '少儿', '儿童', '动画', '卡通',
    ],
  },
  {
    english: ['news', 'headlines', 'current affairs'],
    translated: [
      'nachrichten', 'noticias', 'infos', 'actualités', 'notizie', 'telegiornale', 'wiadomości',
      'informacje', 'notícias', 'jornal', 'новости', 'haber', 'haberler', 'новини', '新闻',
    ],
  },
  {
    english: [
      'movies', 'movie', 'films', 'film', 'cinema',
    ],
    translated: [
      'filme', 'kino', 'películas', 'película', 'cine', 'cinéma', 'filmy', 'filmes', 'фильмы',
      'кино', 'filmler', 'sinema', 'фільми', 'кіно', '电影',
    ],
  },
  {
    english: [
      'music', 'songs', 'song', 'concerts', 'concert',
    ],
    translated: [
      'musik', 'música', 'musique', 'musica', 'muzyka', 'музыка', 'müzik', 'музика', '音乐',
    ],
  },
  {
    english: [
      'documentaries', 'documentary', 'docs', 'history', 'nature',
    ],
    translated: [
      'dokumentation', 'doku', 'documentales', 'documental', 'documentaires', 'documentaire',
      'documentari', 'documentario', 'dokumenty', 'dokumentalne', 'documentários', 'documentário',
      'документальные', 'документальный', 'belgesel', 'документальні', 'документальний', '纪录片',
    ],
  },
];

const STOP_WORDS = new Set(['find', 'me', 'show', 'watch', 'for', 'please', 'channel', 'channels', 'program', 'programs']);

// NFD leaves ASCII as is and strips no mark from it, so skip both there.
const ASCII_ONLY = /^[\x00-\x7f]*$/;

function fold(value: string): string {
  if (ASCII_ONLY.test(value)) return value.toLowerCase();
  return foldNonAsciiSearchText(value);
}

function splitFolded(value: string): string[] {
  return splitLetterNumberTokens(value);
}

function tokens(value: string): string[] {
  return splitFolded(fold(value));
}

function queryTokens(query: string): string[] {
  const all = tokens(query);
  const meaningful = all.filter(token => !STOP_WORDS.has(token));
  return meaningful.length ? meaningful : all;
}

let synonymGroups: { english: Map<string, string[]>; all: Map<string, string[]> } | null = null;

function groupMap(multilingual: boolean): Map<string, string[]> {
  const byWord = new Map<string, string[]>();
  SYNONYM_GROUPS.forEach(({ english, translated }) => {
    const group: string[] = [];
    for (const word of multilingual ? english.concat(translated) : english) {
      const folded = fold(word);
      if (group.indexOf(folded) < 0) group.push(folded);
    }
    for (const word of group) if (!byWord.has(word)) byWord.set(word, group);
  });
  return byWord;
}

function synonymsByWord(multilingual: boolean): Map<string, string[]> {
  if (!synonymGroups) {
    synonymGroups = {
      english: groupMap(false),
      all: groupMap(true),
    };
  }
  return multilingual ? synonymGroups.all : synonymGroups.english;
}

function variants(token: string, multilingual: boolean): string[] {
  const group = synonymsByWord(multilingual).get(token);
  return group ? [token, ...group.filter(value => value !== token)] : [token];
}

/** Each query word with its synonyms, as fuzzy matching tries them. */
export function queryVariants(query: string, multilingual: boolean): string[][] {
  return queryTokens(query).map(token => variants(token, multilingual));
}

/** Whether a query has a genre word the UI languages translate, which a settled ranking tries. */
export function hasMultilingualSynonyms(query: string): boolean {
  return queryTokens(query).some(token => variants(token, true).length > variants(token, false).length);
}

function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    let edits = 0;
    for (let i = 0; i < a.length;) {
      if (a[i] === b[i]) {
        i++;
        continue;
      }
      if (edits > 0) return false;
      edits++;
      if (i + 1 < a.length && a[i] === b[i + 1] && a[i + 1] === b[i]) i += 2;
      else i++;
    }
    return true;
  }

  const shorter = a.length < b.length ? a : b;
  const longer = a.length < b.length ? b : a;
  let shortIndex = 0;
  let longIndex = 0;
  let edits = 0;
  while (shortIndex < shorter.length && longIndex < longer.length) {
    if (shorter[shortIndex] === longer[longIndex]) {
      shortIndex++;
      longIndex++;
    } else {
      if (edits > 0) return false;
      edits++;
      longIndex++;
    }
  }
  return true;
}

// A query word and its synonyms, the synonyms bucketed by first character:
// a field token can only equal or start with those sharing its first one.
interface FuzzyTerm {
  word: string;
  typos: boolean;
  synonyms: Map<number, string[]> | null;
}

function fuzzyTerm(variants: string[], strict: boolean): FuzzyTerm {
  const word = variants[0];
  let synonyms: Map<number, string[]> | null = null;
  for (let index = 1; index < variants.length; index++) {
    const synonym = variants[index];
    if (!synonyms) synonyms = new Map();
    const first = synonym.charCodeAt(0);
    const bucket = synonyms.get(first);
    if (bucket) bucket.push(synonym);
    else synonyms.set(first, [synonym]);
  }
  return { word, typos: !strict && word.length >= 4, synonyms };
}

function synonymScore(synonyms: string[] | undefined, token: string): number | null {
  if (!synonyms) return null;
  let best: number | null = null;
  for (const synonym of synonyms) {
    if (token === synonym) return 4;
    if (best === null && token.startsWith(synonym)) best = 5;
  }
  return best;
}

function tokenScore(
  term: FuzzyTerm,
  fieldTokens: string[],
  start: number,
  end: number,
): number | null {
  let best: number | null = null;
  for (let tokenIndex = start; tokenIndex < end; tokenIndex++) {
    const fieldToken = fieldTokens[tokenIndex];
    let score: number | null;
    if (fieldToken === term.word) return 0;
    if (fieldToken.startsWith(term.word)) score = 1;
    else if (term.typos && withinOneEdit(term.word, fieldToken)) score = 2;
    else if (term.synonyms) score = synonymScore(term.synonyms.get(fieldToken.charCodeAt(0)), fieldToken);
    else continue;
    if (score !== null && (best === null || score < best)) best = score;
  }
  return best;
}

const LATIN_CLASS = 1;
const CYRILLIC_CLASS = 2;
const UKRAINIAN_CLASS = 4;
const ALL_CLASSES = LATIN_CLASS | CYRILLIC_CLASS | UKRAINIAN_CLASS;
const SCRIPT_CLASS: Record<SearchScript, number> = {
  latin: LATIN_CLASS,
  cyrillic: CYRILLIC_CLASS,
  ukrainian: UKRAINIAN_CLASS,
};

// The scripts `hasScript` tells apart, one bit each.
function classesOf(value: string): number {
  if (!hasScript(value, 'cyrillic')) return hasScript(value, 'latin') ? LATIN_CLASS : 0;
  return (hasScript(value, 'latin') ? LATIN_CLASS : 0) | CYRILLIC_CLASS
    | (hasScript(value, 'ukrainian') ? UKRAINIAN_CLASS : 0);
}

// One character's classes, as `classesOf` finds them.
function charClasses(code: number): number {
  if (code >= 97 && code <= 122) return LATIN_CLASS;
  if (code < 0x400 || code > 0x4ff) return 0;
  return code === 0x454 || code === 0x456 || code === 0x491 ? CYRILLIC_CLASS | UKRAINIAN_CLASS : CYRILLIC_CLASS;
}

// The classes of two or more characters: a token one edit away from the
// value still has each of them.
function classesAfterEdit(value: string): number {
  let once = 0;
  let twice = 0;
  for (let index = 0; index < value.length; index++) {
    const classes = charClasses(value.charCodeAt(index));
    twice |= once & classes;
    once |= classes;
  }
  return twice;
}

// What an item's values must contain for a direct match, and for a fuzzy one:
// every term matches some token, which holds a variant or the word with a typo.
function scriptNeeds(query: string, terms: string[][], strict: boolean): { direct: number; fuzzy: number } {
  let fuzzy = 0;
  for (const term of terms) {
    let need = ALL_CLASSES;
    for (let index = 0; index < term.length; index++) {
      const variant = term[index];
      need &= index === 0 && !strict && variant.length >= 4 ? classesAfterEdit(variant) : classesOf(variant);
    }
    fuzzy |= need;
  }
  return { direct: classesOf(query), fuzzy };
}

const classMemo = new WeakMap<object, Uint8Array>();

// Each entry's script classes, worked out once per list and length.
function listClasses(key: { length: number }, classesAt: (index: number) => number): Uint8Array {
  const cached = classMemo.get(key);
  if (cached && cached.length === key.length) return cached;
  const classes = new Uint8Array(key.length);
  for (let index = 0; index < classes.length; index++) classes[index] = classesAt(index);
  classMemo.set(key, classes);
  return classes;
}

function preparedClasses<T>(items: PreparedSearchItem<T>[]): Uint8Array {
  return listClasses(items, (index) => {
    const values = items[index].values;
    let classes = 0;
    for (let field = 0; field < values.length && classes !== ALL_CLASSES; field++) classes |= classesOf(values[field]);
    return classes;
  });
}

function nameClasses<T>(index: PreparedNameSearchIndex<T>): Uint8Array {
  return listClasses(index.values, position => classesOf(index.values[position]));
}

export interface PreparedSearchItem<T> {
  item: T;
  values: string[];
  fieldTokens: string[];
  fieldTokenOffsets: readonly number[];
}

export interface PreparedNameSearchIndex<T> {
  items: T[];
  values: string[];
}

export interface PackedNameIndex {
  text: string;
  ends: Uint32Array;
}

export interface RankedSearchResult<T> {
  items: T[];
}

interface ScoredSearchItem<T> {
  item: T;
  score: number;
  idx: number;
}

interface ScoredNameItem<T> {
  item: T;
  tier: number;
  pos: number;
  len: number;
  idx: number;
}

export { fold as foldSearchText };

// Only the finished items survive a build, not the lookup tables.
function searchItemBuilder(size: number) {
  const words = new Array<string>(Math.min(size, CONFIG.SEARCH.SHARED_TOKENS));
  const layouts = new Map<string, readonly number[]>();
  let previous: readonly number[] = [];
  const boundaries = [0];
  function layout(count: number): readonly number[] {
    boundaries.length = count + 1;
    if (previous.length === boundaries.length && boundaries.every((end, i) => end === previous[i])) {
      return previous;
    }
    const key = boundaries.join(',');
    const known = layouts.get(key);
    previous = known ?? boundaries.slice();
    if (!known && layouts.size < CONFIG.SEARCH.SHARED_TOKEN_LAYOUTS) layouts.set(key, previous);
    return previous;
  }

  return <T>(item: T, folded: string[]): PreparedSearchItem<T> => {
    // filter() and push() leave spare capacity that a large index pays for per row.
    let count = 0;
    for (const value of folded) if (value) count++;
    const values = new Array<string>(count);
    const tokens: string[] = [];
    let field = 0;
    for (const value of folded) {
      if (!value) continue;
      values[field++] = value;
      for (const token of splitLetterNumberParts(value)) {
        if (!token) continue;
        // Avoid hashing every unique stream number. Collisions only evict a word.
        const slot = ((token.length * 31 + token.charCodeAt(0)) * 31
          + token.charCodeAt(token.length - 1)) % words.length;
        const known = words[slot];
        if (known === token) tokens.push(known);
        else {
          words[slot] = token;
          tokens.push(token);
        }
      }
      boundaries[field] = tokens.length;
    }
    return { item, values, fieldTokens: tokens.slice(), fieldTokenOffsets: layout(count) };
  };
}

// The scoring rules, shared with the worker's programme index.
export {
  ALL_CLASSES,
  BoundedHeap,
  classesOf,
  compareScored,
  directScore,
  fuzzyTerm,
  SCRIPT_CLASS,
  scriptNeeds,
  tokenScore,
  type FuzzyTerm,
  type ScoredSearchItem,
};

export function prepareSearchDocuments(documents: string[][], format: 'raw' | 'folded'): PreparedSearchItem<number>[] {
  const prepare = searchItemBuilder(documents.length);
  return documents.map((fields, index) => prepare(index, format === 'folded' ? fields : fields.map(fold)));
}

export function prepareSearchItems<T>(items: T[], fields: (item: T) => string[]): PreparedSearchItem<T>[] {
  const prepare = searchItemBuilder(items.length);
  return items.map(item => prepare(item, fields(item).map(fold)));
}

export function prepareNameSearchItems<T extends { name: string }>(
  items: T[],
): PreparedNameSearchIndex<T> {
  return {
    items,
    values: items.map(item => fold(item.name)),
  };
}

function compareScored<T>(a: ScoredSearchItem<T>, b: ScoredSearchItem<T>): number {
  return a.score - b.score || a.idx - b.idx;
}

function compareNameScored<T>(a: ScoredNameItem<T>, b: ScoredNameItem<T>): number {
  return a.tier - b.tier
    || a.pos - b.pos
    || a.len - b.len
    || a.idx - b.idx;
}

function directScore<T>(
  prepared: PreparedSearchItem<T>,
  query: string,
  strict: boolean,
): number | null {
  let best: number | null = null;
  for (let fieldIndex = 0; fieldIndex < prepared.values.length; fieldIndex++) {
    const value = prepared.values[fieldIndex];
    const pos = value.indexOf(query);
    if (pos === -1) continue;
    const tier = value === query
      ? 0
      : pos === 0
        ? 1
        : !isLetterOrNumber(value[pos - 1]) ? 2 : 3;
    if (strict && tier === 3) continue;
    const score = tier * 1000 + fieldIndex * 100 + pos * 10 + value.length;
    if (best === null || score < best) best = score;
  }
  return best;
}

function fuzzyScore<T>(
  prepared: PreparedSearchItem<T>,
  terms: FuzzyTerm[],
): number | null {
  let total = 10000;
  for (const term of terms) {
    let best: number | null = null;
    for (let fieldIndex = 0; fieldIndex < prepared.values.length; fieldIndex++) {
      const score = tokenScore(
        term,
        prepared.fieldTokens,
        prepared.fieldTokenOffsets[fieldIndex],
        prepared.fieldTokenOffsets[fieldIndex + 1],
      );
      if (score !== null) {
        const weighted = score + fieldIndex * 10;
        if (best === null || weighted < best) best = weighted;
      }
    }
    if (best === null) return null;
    total += best;
  }
  return total;
}

class BoundedHeap<T> {
  private values: T[] = [];

  constructor(
    private limit: number,
    private compare: (a: T, b: T) => number,
  ) {}

  // Return the rejected or displaced entry so a broad search can reuse its storage.
  add(value: T): T | undefined {
    if (this.values.length < this.limit) {
      this.values.push(value);
      this.bubbleUp(this.values.length - 1);
      return undefined;
    }
    const worst = this.values[0];
    if (this.compare(value, worst) >= 0) return value;
    this.values[0] = value;
    this.bubbleDown(0);
    return worst;
  }

  sorted(): T[] {
    return this.values.sort(this.compare);
  }

  private bubbleUp(start: number): void {
    let index = start;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.compare(this.values[parent], this.values[index]) >= 0) break;
      [this.values[parent], this.values[index]] = [this.values[index], this.values[parent]];
      index = parent;
    }
  }

  private bubbleDown(start: number): void {
    let index = start;
    while (true) {
      const left = index * 2 + 1;
      const right = left + 1;
      let worse = index;
      if (left < this.values.length
          && this.compare(this.values[left], this.values[worse]) > 0) worse = left;
      if (right < this.values.length
          && this.compare(this.values[right], this.values[worse]) > 0) worse = right;
      if (worse === index) return;
      [this.values[index], this.values[worse]] = [this.values[worse], this.values[index]];
      index = worse;
    }
  }
}

/**
 * `strict` matches whole words and word starts only, without typos, for
 * keywords an AI model chose rather than a person typed. `byScript` skips
 * the items whose scripts cannot match, from classes kept with the list.
 */
export function rankPreparedTopK<T>(
  items: PreparedSearchItem<T>[],
  query: string,
  limit: number,
  fuzzyFill = limit,
  multilingual = false,
  strict = false,
  byScript = false,
): RankedSearchResult<T> {
  const q = fold(query.trim());
  const variantLists = queryVariants(query, multilingual);
  if (!q || !variantLists.length || limit <= 0) return { items: [] };
  const classes = byScript ? preparedClasses(items) : null;
  const needs = classes ? scriptNeeds(q, variantLists, strict) : { direct: 0, fuzzy: 0 };
  const heap = new BoundedHeap<ScoredSearchItem<T>>(limit, compareScored);
  const directMatches = new Uint8Array(items.length);
  let matches = 0;
  for (let i = 0; i < items.length; i++) {
    if (classes && (classes[i] & needs.direct) !== needs.direct) continue;
    const prepared = items[i];
    const score = directScore(prepared, q, strict);
    if (score === null) continue;
    directMatches[i] = 1;
    matches++;
    heap.add({ item: prepared.item, score, idx: i });
  }
  if (matches < fuzzyFill) {
    const terms = variantLists.map(list => fuzzyTerm(list, strict));
    for (let i = 0; i < items.length; i++) {
      if (directMatches[i]) continue;
      if (classes && (classes[i] & needs.fuzzy) !== needs.fuzzy) continue;
      const prepared = items[i];
      const score = fuzzyScore(prepared, terms);
      if (score === null) continue;
      heap.add({ item: prepared.item, score, idx: i });
    }
  }
  return { items: heap.sorted().map(value => value.item) };
}

function nameMatches<T>(limit: number, queryLength: number, strict: boolean) {
  const heap = new BoundedHeap<ScoredNameItem<T>>(limit, compareNameScored);
  let spare: ScoredNameItem<T> | undefined;
  return {
    add(item: T, idx: number, text: string, at: number, start: number, end: number): void {
      const pos = at - start;
      const len = end - start;
      const tier = len === queryLength ? 0 : pos === 0 ? 1 : !isLetterOrNumber(text[at - 1]) ? 2 : 3;
      if (strict && tier === 3) return;
      if (!spare) {
        spare = { item, tier, pos, len, idx };
      } else {
        spare.item = item;
        spare.tier = tier;
        spare.pos = pos;
        spare.len = len;
        spare.idx = idx;
      }
      spare = heap.add(spare);
    },
    result: (): RankedSearchResult<T> => ({ items: heap.sorted().map(value => value.item) }),
  };
}

export function rankPackedNamesTopK(
  index: PackedNameIndex,
  query: string,
  limit: number,
  strict = false,
): RankedSearchResult<number> {
  const q = fold(query.trim());
  if (!q || limit <= 0) return { items: [] };
  const { text, ends } = index;
  const matches = nameMatches<number>(limit, q.length, strict);
  let i = 0;
  let at = text.indexOf(q);
  while (at >= 0 && i < ends.length) {
    while (i < ends.length && ends[i] <= at) i++;
    if (i === ends.length) break;
    const end = ends[i];
    // The packed text has no separators. Ignore hits spanning two titles.
    if (at + q.length <= end) matches.add(i, i, text, at, i ? ends[i - 1] : 0, end);
    at = text.indexOf(q, end);
    i++;
  }
  return matches.result();
}

export function rankPreparedNamesTopK<T>(
  index: PreparedNameSearchIndex<T>,
  query: string,
  limit: number,
  strict = false,
  byScript = false,
): RankedSearchResult<T> {
  const q = fold(query.trim());
  if (!q || limit <= 0) return { items: [] };
  const classes = byScript ? nameClasses(index) : null;
  const need = classes ? classesOf(q) : 0;
  const matches = nameMatches<T>(limit, q.length, strict);
  for (let i = 0; i < index.items.length; i++) {
    if (classes && (classes[i] & need) !== need) continue;
    const value = index.values[i];
    const pos = value.indexOf(q);
    if (pos !== -1) matches.add(index.items[i], i, value, pos, 0, value.length);
  }
  return matches.result();
}

const scriptMemo = new WeakMap<object, { size: number; known: Partial<Record<SearchScript, boolean>> }>();

// Whether a list uses a script, worked out once per list and length, since a
// list may grow in place.
function memoScript(key: { length: number }, script: SearchScript, scan: () => boolean): boolean {
  let entry = scriptMemo.get(key);
  if (!entry || entry.size !== key.length) scriptMemo.set(key, entry = { size: key.length, known: {} });
  const cached = entry.known[script];
  if (cached !== undefined) return cached;
  return (entry.known[script] = scan());
}

export function preparedHaveScript<T>(items: PreparedSearchItem<T>[], script: SearchScript): boolean {
  return memoScript(items, script, () => items.some(item => item.values.some(value => hasScript(value, script))));
}

export function namesHaveScript<T>(index: PreparedNameSearchIndex<T>, script: SearchScript): boolean {
  return memoScript(index.values, script, () => index.values.some(value => hasScript(value, script)));
}

export function packedNamesHaveScript(index: PackedNameIndex, script: SearchScript): boolean {
  return memoScript(index.ends, script, () => hasScript(index.text, script));
}

/**
 * The query, then its transliterations the searched items' scripts can match
 * (none without `hasTarget`), then the alternatives, without repeats once folded.
 */
export function expandedQueries(
  query: string,
  alternatives: readonly string[] | undefined,
  hasTarget: ((script: SearchScript) => boolean) | null,
): string[] {
  const queries = [query];
  const seen = new Set([fold(query.trim())]);
  const add = (value: string): void => {
    const folded = fold(value.trim());
    if (!folded || seen.has(folded)) return;
    seen.add(folded);
    queries.push(value);
  };
  if (hasTarget) {
    for (const other of transliterateQuery(fold(query.trim()))) {
      if (hasTarget(other.script)) add(other.text);
    }
  }
  if (alternatives) alternatives.forEach(add);
  return queries;
}

/** Whether the query has a spelling in another script that the searched items use. */
export function transliterates(query: string, hasTarget: (script: SearchScript) => boolean): boolean {
  return transliterateQuery(fold(query.trim())).some(other => hasTarget(other.script));
}

/**
 * Ranks the first query as usual; each further query only fills the slots
 * left, so its matches follow every match of the queries before it. Adds the
 * further queries that placed an item to `contributed`.
 */
export function rankExpanded<T>(
  queries: readonly string[],
  limit: number,
  rank: (query: string) => T[],
  contributed?: Set<string>,
): T[] {
  const items = rank(queries[0]).slice(0, limit);
  if (queries.length < 2) return items;
  const seen = new Set(items);
  for (let i = 1; i < queries.length && items.length < limit; i++) {
    const before = items.length;
    for (const item of rank(queries[i])) {
      if (items.length >= limit) break;
      if (seen.has(item)) continue;
      seen.add(item);
      items.push(item);
    }
    if (contributed && items.length > before) contributed.add(queries[i]);
  }
  return items;
}

export function rankPrepared<T>(items: PreparedSearchItem<T>[], query: string): T[] {
  return rankPreparedTopK(items, query, items.length).items;
}

export function rankByFields<T>(items: T[], query: string, fields: (item: T) => string[]): T[] {
  return rankPrepared(prepareSearchItems(items, fields), query);
}

export function rankByName<T extends { name: string }>(items: T[], query: string): T[] {
  return rankPreparedNamesTopK(
    prepareNameSearchItems(items),
    query,
    items.length,
  ).items;
}

export function rankChannels<T extends { name: string; group: string; sourceName?: string }>(
  items: T[],
  query: string,
): T[] {
  // A renamed channel stays findable under its source name too.
  return rankByFields(items, query, item => [item.name, item.group, item.sourceName ?? '']);
}
