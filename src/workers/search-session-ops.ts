import {
  rankPackedNamesTopK,
  rankPreparedNamesTopK,
  rankPreparedTopK,
  type PackedNameIndex,
  type PreparedNameSearchIndex,
  type PreparedSearchItem,
  type RankedSearchResult,
} from '../utils/channel-search';
import { baseName, compactChannelName, compactName, untaggedBaseName } from '../utils/compact-name';
import { matchesCatalogCategory } from '../utils/catalog-items';
import { liveProtectionTest, type LiveProtection } from '../utils/live-protection';
import { cleanSearchTitle } from '../services/subtitle-search/title-cleanup';
import { interleave, namesByCount } from '../services/ask-search/execute';
import { inWindows } from '../services/ask-search/time-window';
import type { ProgrammeList } from './programme-search-index';
import { runLookupOf } from './search-cache-documents';
import type { CachedChannelSource } from './search-guide-match';
import { NAME_SEPARATOR, PLAYLIST_FIELD, sourceIndexValue, taggedBaseName, type SourceIndex } from './search-source-index';
import type {
  SearchCachedProgrammes,
  SearchCatalogOp,
  SearchChannelsOp,
  SearchChannelsResponse,
  SearchProgrammesRequest,
} from './tasks';

/** Where each programme of a session comes from, so its times and genre can be read. */
export interface ProgrammeTable {
  runChannels: Uint32Array;
  runCounts: Uint32Array;
  // The session's index of each run's first programme.
  runFirst: Uint32Array;
  runSources: SourceIndex[];
  // The source index's position of each run's first programme.
  runPositions: Uint32Array;
  runShifts: Int32Array;
  // Runs of one guide channel, shifted alike, list the same programmes.
  runKeys: string[];
  total: number;
}

// The runs' sources must hold programme times; an index without them gives none.
export function programmeTable(indexes: SourceIndex[], request: SearchCachedProgrammes): ProgrammeTable | null {
  const runs = request.runChannels.length;
  const runFirst = new Uint32Array(runs);
  const runPositions = new Uint32Array(runs);
  const runShifts = new Int32Array(runs);
  const runSources: SourceIndex[] = new Array(runs);
  const runKeys: string[] = new Array(runs);
  let total = 0;
  for (let run = 0; run < runs; run++) {
    const index = indexes[request.runRecords[run]];
    if (!index || !index.starts || !index.stops || !index.categories || !index.categoryNames) return null;
    const position = runLookupOf(index).positions.get(request.runIds[run]);
    if (position === undefined) return null;
    const shift = request.runShifts ? request.runShifts[run] : 0;
    runFirst[run] = total;
    runPositions[run] = runLookupOf(index).starts[position];
    runShifts[run] = shift;
    runSources[run] = index;
    runKeys[run] = `${index.key}\u0001${request.runIds[run]}\u0001${String(shift)}`;
    total += request.runCounts[run];
  }
  return {
    runChannels: request.runChannels,
    runCounts: request.runCounts,
    runFirst,
    runSources,
    runPositions,
    runShifts,
    runKeys,
    total,
  };
}

/** What the worker knows of a session's channels, past their folded search fields. */
export interface ChannelFacts {
  count: number;
  // Folded [name, group, source name].
  documents: string[][];
  // As shown, when known: the override the page sent, or the posted document.
  raw: (channel: number) => string[] | null;
  source: CachedChannelSource | null;
}

// The group key a channel's group rules and hide setting go by.
function groupKeyOf(facts: ChannelFacts, channel: number, groupKeys: Map<number, string>): string | null {
  const source = facts.source;
  if (!source || !source.index.groups || !source.index.groupNames) return null;
  return groupKeys.get(channel) ?? source.index.groupNames[source.index.groups[source.request.selection[channel]]];
}

function displayGroup(facts: ChannelFacts, channel: number): string {
  const raw = facts.raw(channel);
  if (raw) return raw[1];
  const source = facts.source;
  if (!source || !source.index.groups || !source.index.groupNames) return facts.documents[channel][1];
  return source.index.groupNames[source.index.groups[source.request.selection[channel]]];
}

function compactOf(facts: ChannelFacts, channel: number): string {
  const raw = facts.raw(channel);
  return compactChannelName(raw ? raw[0] : facts.documents[channel][0]);
}

function baseOf(facts: ChannelFacts, channel: number): string {
  const raw = facts.raw(channel);
  if (raw) return baseName(raw[0]);
  const source = facts.source;
  const folded = facts.documents[channel][0];
  if (!source) return baseName(folded);
  return taggedBaseName(source.index, source.request.selection[channel]) ?? untaggedBaseName(folded);
}

/**
 * Which channels the rules protect, 1 each; null with no rules. Channels the
 * worker can't place in their playlist and group are all guarded.
 */
export function guardMask(facts: ChannelFacts, rules: LiveProtection | null): Uint8Array | null {
  if (!rules) return null;
  const mask = new Uint8Array(facts.count);
  if (rules.exhaustive) {
    for (const channel of rules.protected) if (channel >= 0 && channel < facts.count) mask[channel] = 1;
    if (rules.covered !== undefined && rules.covered < facts.count) mask.fill(1, Math.max(0, rules.covered));
    return mask;
  }
  const source = facts.source;
  if (!source || !source.index.groups || !source.index.groupNames) {
    mask.fill(1);
    return mask;
  }
  const protects = liveProtectionTest(rules);
  const { index, request } = source;
  const groupKeys = new Map<number, string>(request.groupKeys ?? []);
  for (let channel = 0; channel < facts.count; channel++) {
    const ids = sourceIndexValue(index, request.selection[channel], PLAYLIST_FIELD.playlistIds);
    if (protects(channel, ids ? ids.split(NAME_SEPARATOR) : [], groupKeyOf(facts, channel, groupKeys)!)) mask[channel] = 1;
  }
  return mask;
}

/**
 * Channels hidden in the list, by their own setting or their group's; null
 * when the worker can't place a channel in its group.
 */
export function hiddenMask(facts: ChannelFacts, hidden: { channels: number[]; groups: string[] }): Uint8Array | null {
  const mask = new Uint8Array(facts.count);
  for (const channel of hidden.channels) if (channel >= 0 && channel < facts.count) mask[channel] = 1;
  if (!hidden.groups.length) return mask;
  if (!facts.source) return null;
  const groups = new Set(hidden.groups);
  const groupKeys = new Map<number, string>(facts.source.request.groupKeys ?? []);
  for (let channel = 0; channel < facts.count; channel++) {
    if (groups.has(groupKeyOf(facts, channel, groupKeys)!)) mask[channel] = 1;
  }
  return mask;
}

/** AI genre labels by a title key's first hash, then its second. */
export type AiGenreMap = Map<number, Map<number, string>>;

export function aiGenreMap(entries: Array<[number, number, string]>): AiGenreMap {
  const map: AiGenreMap = new Map();
  for (const [first, second, label] of entries) {
    let inner = map.get(first);
    if (!inner) map.set(first, inner = new Map());
    inner.set(second, label);
  }
  return map;
}

export interface SessionProgrammes {
  list: ProgrammeList;
  table: ProgrammeTable;
}

/** Reads each programme's times and genre from the run it belongs to. */
export class ProgrammeReader {
  private readonly runOf: Uint32Array;

  constructor(private readonly table: ProgrammeTable, private readonly aiGenres: AiGenreMap | null) {
    this.runOf = new Uint32Array(table.total);
    for (let run = 0; run < table.runCounts.length; run++) {
      this.runOf.fill(run, table.runFirst[run], table.runFirst[run] + table.runCounts[run]);
    }
  }

  private position(programme: number): { source: SourceIndex; at: number; shift: number } {
    const run = this.runOf[programme];
    const table = this.table;
    return {
      source: table.runSources[run],
      at: table.runPositions[run] + programme - table.runFirst[run],
      shift: table.runShifts[run] * 60000,
    };
  }

  start(programme: number): number {
    const { source, at, shift } = this.position(programme);
    return source.starts![at] * 1000 + shift;
  }

  stop(programme: number): number {
    const { source, at, shift } = this.position(programme);
    return source.stops![at] * 1000 + shift;
  }

  // The guide's category, else the AI's genre for the title.
  genre(programme: number): string {
    const { source, at } = this.position(programme);
    const category = source.categoryNames![source.categories![at]];
    if (category || !this.aiGenres) return category;
    const keys = source.titleKeys;
    if (!keys || !keys[at * 2]) return '';
    return this.aiGenres.get(keys[at * 2])?.get(keys[at * 2 + 1]) ?? '';
  }

  // How many programmes before this one on its run start at the same time:
  // the page's guide lists those in the same order.
  ordinal(programme: number): number {
    const run = this.runOf[programme];
    const start = this.start(programme);
    let ordinal = 0;
    for (let other = this.table.runFirst[run]; other < programme; other++) {
      if (this.start(other) === start) ordinal++;
    }
    return ordinal;
  }
}

// Live first, then upcoming by start, then past from the latest; a stable
// insertion keeps the collection order among equals.
function firstByAiring(items: number[], reader: ProgrammeReader, now: number, limit: number): number[] {
  const airing = (programme: number): number =>
    reader.stop(programme) <= now ? 2 : reader.start(programme) > now ? 1 : 0;
  const order = (a: number, b: number): number => {
    const ra = airing(a);
    const rb = airing(b);
    if (ra !== rb) return ra - rb;
    const diff = reader.start(a) - reader.start(b);
    return ra === 2 ? -diff : diff;
  };
  const buckets: number[][] = [[], [], []];
  for (const item of items) {
    const bucket = buckets[airing(item)];
    if (bucket.length >= limit && order(item, bucket[bucket.length - 1]) >= 0) continue;
    let at = bucket.length;
    while (at > 0 && order(item, bucket[at - 1]) < 0) at--;
    bucket.splice(at, 0, item);
    if (bucket.length > limit) bucket.pop();
  }
  return buckets[0].concat(buckets[1], buckets[2]).slice(0, limit);
}

/**
 * The programmes AI search's filter names, as collectPrograms, matchPrograms,
 * and rankPrograms find them on the page.
 */
export function findProgrammes(
  request: SearchProgrammesRequest,
  facts: ChannelFacts,
  programmes: SessionProgrammes,
  reader: ProgrammeReader,
  mask: Uint8Array | null,
): number[] {
  const { table, list } = programmes;
  const runsOf = new Map<number, number[]>();
  for (let run = 0; run < table.runChannels.length; run++) {
    const channel = table.runChannels[run];
    const runs = runsOf.get(channel);
    if (runs) runs.push(run);
    else runsOf.set(channel, [run]);
  }
  const order: number[] = [];
  if (request.channels) {
    for (const channel of request.channels) if (channel >= 0 && channel < facts.count) order.push(channel);
  } else {
    for (let channel = 0; channel < facts.count; channel++) order.push(channel);
  }
  const groups = request.groups;
  const genres = request.genres;
  const windows = request.windows;
  const listed = new Set<string>();
  const candidates: number[] = [];
  if (request.startsIn) return startingIn(request, order, runsOf, table, reader, mask);
  for (const channel of order) {
    if (mask && mask[channel]) continue;
    if (groups.length && groups.indexOf(displayGroup(facts, channel).trim()) < 0) continue;
    for (const run of runsOf.get(channel) ?? []) {
      if (listed.has(table.runKeys[run])) continue;
      listed.add(table.runKeys[run]);
      const first = table.runFirst[run];
      for (let programme = first; programme < first + table.runCounts[run]; programme++) {
        if (genres.length && genres.indexOf(reader.genre(programme).trim()) < 0) continue;
        if (windows && !inWindows(windows, reader.start(programme), reader.stop(programme))) continue;
        candidates.push(programme);
      }
    }
  }
  const { keywords, now, limit } = request;
  if (!candidates.length) return [];
  if (!keywords.length) return firstByAiring(candidates, reader, now, limit);
  const matched = new Set<number>();
  for (const keyword of keywords) {
    // The model's words: whole words and word starts, no typo matches.
    const matches = list.matcher(keyword, candidates.length);
    for (const programme of candidates) if (matches(programme)) matched.add(programme);
  }
  const hits = firstByAiring(candidates.filter(item => matched.has(item)), reader, now, limit);
  const topic = groups.length > 0 || genres.length > 0;
  if (!topic || hits.length >= limit) return hits;
  return hits.concat(firstByAiring(candidates.filter(item => !matched.has(item)), reader, now, limit - hits.length));
}

// What starts in each window on the channels, window by window in start
// order, as the guide's time index lists it.
function startingIn(
  request: SearchProgrammesRequest,
  order: number[],
  runsOf: Map<number, number[]>,
  table: ProgrammeTable,
  reader: ProgrammeReader,
  mask: Uint8Array | null,
): number[] {
  const found: number[] = [];
  for (const [from, to] of request.windows ?? [[-Infinity, Infinity]]) {
    const listed = new Set<string>();
    const window: number[] = [];
    for (const channel of order) {
      if (mask && mask[channel]) continue;
      for (const run of runsOf.get(channel) ?? []) {
        if (listed.has(table.runKeys[run])) continue;
        listed.add(table.runKeys[run]);
        const first = table.runFirst[run];
        for (let programme = first; programme < first + table.runCounts[run]; programme++) {
          const start = reader.start(programme);
          if (start >= from && start < to) window.push(programme);
        }
      }
    }
    // A stable sort keeps the guide's order among equal starts.
    const starts = window.map(programme => reader.start(programme));
    const positions = window.map((_programme, position) => position);
    positions.sort((a, b) => starts[a] - starts[b] || a - b);
    for (const position of positions) found.push(window[position]);
    if (found.length >= request.limit) break;
  }
  return found.slice(0, request.limit);
}

// The language a list's names are written in, where most of them use one
// script that tells it; a Latin list tells nothing.
function namesLanguage(names: string[]): string {
  const scripts: Array<[string, RegExp]> = [
    // Folding decomposes Hangul syllables into their jamo.
    ['Japanese', /[\u3040-\u30ff]/], ['Korean', /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f\ua960-\ua97f\ud7b0-\ud7ff]/],
    ['Chinese', /[\u4e00-\u9fff]/],
    ['Russian or Ukrainian', /[\u0400-\u04ff]/], ['Arabic', /[\u0600-\u06ff]/], ['Greek', /[\u0370-\u03ff]/],
    ['Hebrew', /[\u0590-\u05ff]/], ['Thai', /[\u0e00-\u0e7f]/],
  ];
  if (!names.length) return '';
  for (const [language, script] of scripts) {
    let count = 0;
    for (const name of names) if (script.test(name)) count++;
    if (count * 2 > names.length) return language;
  }
  return '';
}

/** The groups, guide genres, and names' language of the channels a viewer may see. */
export function vocabulary(
  facts: ChannelFacts,
  table: ProgrammeTable | null,
  reader: ProgrammeReader | null,
  mask: Uint8Array | null,
  hidden: Uint8Array | null,
): { groups: string[]; genres: string[]; script: string } {
  const groups: string[] = [];
  const names: string[] = [];
  for (let channel = 0; channel < facts.count; channel++) {
    if ((mask && mask[channel]) || (hidden && hidden[channel])) continue;
    groups.push(displayGroup(facts, channel));
    const raw = facts.raw(channel);
    names.push(raw ? raw[0] : facts.documents[channel][0]);
  }
  const genres: string[] = [];
  if (table && reader) {
    const listed = new Set<string>();
    for (let run = 0; run < table.runChannels.length; run++) {
      const channel = table.runChannels[run];
      if ((mask && mask[channel]) || (hidden && hidden[channel])) continue;
      if (listed.has(table.runKeys[run])) continue;
      listed.add(table.runKeys[run]);
      const first = table.runFirst[run];
      for (let programme = first; programme < first + table.runCounts[run]; programme++) {
        const genre = reader.genre(programme);
        if (genre) genres.push(genre);
      }
    }
  }
  return { groups: namesByCount(groups), genres: namesByCount(genres), script: namesLanguage(names) };
}

// Items by keyword: matches first, in rank order, each keyword in turn; with
// keepRest, the others follow in list order.
function rankNamed(index: PreparedNameSearchIndex<number>, keywords: string[], keepRest: boolean, limit: number): number[] {
  if (!keywords.length) return index.items.slice(0, limit);
  const matched = namedBy(index, keywords, limit);
  if (!keepRest || matched.length >= limit) return matched;
  const seen = new Set(matched);
  for (const item of index.items) {
    if (matched.length >= limit) break;
    if (!seen.has(item)) matched.push(item);
  }
  return matched;
}

function namedBy(index: PreparedNameSearchIndex<number>, keywords: string[], limit: number): number[] {
  return interleave(keywords.map(keyword => rankPreparedNamesTopK(index, keyword, limit, true).items), limit);
}

/** The phone remote's and AI search's questions about the channels a viewer may see. */
export function channelsOp(
  op: SearchChannelsOp,
  facts: ChannelFacts,
  items: PreparedSearchItem<number>[],
  mask: Uint8Array | null,
): SearchChannelsResponse {
  const visible = (channel: number): boolean => !mask || !mask[channel];
  switch (op.kind) {
    case 'rank': {
      const subset = op.subset
        ? op.subset.filter(channel => channel >= 0 && channel < facts.count && visible(channel))
        : null;
      if (op.byName) {
        const index = { items: [] as number[], values: [] as string[] };
        for (const channel of subset ?? facts.documents.map((_document, at) => at)) {
          if (!visible(channel)) continue;
          index.items.push(channel);
          index.values.push(facts.documents[channel][0]);
        }
        return { lists: op.queries.map(query => rankPreparedNamesTopK(index, query, op.limit, !!op.strict).items) };
      }
      // A subset ranks as its own list, in its own order.
      const ranked = subset ? subset.map(channel => byChannel(items, channel)).filter(isItem) : items;
      // Typo matches join whenever any channel is left unmatched, as rankChannels ranks.
      return {
        lists: op.queries.map(query => rankPreparedTopK(ranked, query, op.limit, ranked.length, false, !!op.strict).items),
      };
    }
    case 'groups': {
      const candidates: number[] = [];
      const values: string[] = [];
      for (let channel = 0; channel < facts.count; channel++) {
        if (!visible(channel) || op.groups.indexOf(displayGroup(facts, channel).trim()) < 0) continue;
        candidates.push(channel);
        values.push(facts.documents[channel][0]);
      }
      return { lists: [rankNamed({ items: candidates, values }, op.keywords, true, op.limit)] };
    }
    case 'exact':
      return { channel: exactChannel(op.wanted, op.searched, facts, visible) };
    case 'spoken': {
      let spoken = -1;
      let length = 0;
      for (let channel = 0; channel < facts.count; channel++) {
        if (!visible(channel)) continue;
        const name = compactOf(facts, channel);
        if (name.length <= op.written.length || name.indexOf(op.written) < 0 || op.said.indexOf(name) < 0) continue;
        if (spoken < 0 || name.length > length) {
          spoken = channel;
          length = name.length;
        }
      }
      return { channel: spoken };
    }
    case 'numbered': {
      for (let channel = 0; channel < facts.count; channel++) {
        if (!visible(channel)) continue;
        const name = compactOf(facts, channel);
        // A short name ("E") inside "channel5" is no channel the number names.
        if (name && op.keywords.some(keyword => name.indexOf(keyword) >= 0
          || (name.indexOf(op.written) >= 0 && keyword.indexOf(name) >= 0))) return { found: true };
      }
      return { found: false };
    }
  }
}

// The channel a compacted name names: the searched ones first, then any;
// else the one channel whose name is it with a tag or a quality around it.
function exactChannel(
  wanted: string[],
  searched: number[],
  facts: ChannelFacts,
  visible: (channel: number) => boolean,
): number {
  if (!wanted.length) return -1;
  const rows = searched.filter(channel => channel >= 0 && channel < facts.count && visible(channel));
  for (const channel of rows) if (compactOf(facts, channel) === wanted[0]) return channel;
  const has = (map: object, name: string): boolean => Object.prototype.hasOwnProperty.call(map, name);
  const named: Record<string, number> = {};
  const order: number[] = [];
  for (const channel of rows) {
    const name = compactOf(facts, channel);
    if (name && !has(named, name)) {
      named[name] = channel;
      order.push(channel);
    }
  }
  const listed: Record<string, number> = {};
  for (let channel = 0; channel < facts.count; channel++) {
    if (!visible(channel)) continue;
    const name = compactOf(facts, channel);
    if (name && !has(named, name) && !has(listed, name)) {
      listed[name] = channel;
      order.push(channel);
    }
  }
  for (const name of wanted) {
    if (has(named, name)) return named[name];
    if (has(listed, name)) return listed[name];
  }
  const bases: Record<string, number[]> = {};
  for (const channel of order) {
    const base = baseOf(facts, channel);
    if (!base) continue;
    const list = bases[base] || (bases[base] = []);
    const name = compactOf(facts, channel);
    if (list.every(other => compactOf(facts, other) !== name)) list.push(channel);
  }
  for (const name of wanted) {
    const found = bases[baseName(name)] || [];
    if (found.length === 1) return found[0];
  }
  return -1;
}

// Prepared channel items keep their channel index, in order, so one is found by it.
function byChannel(items: PreparedSearchItem<number>[], channel: number): PreparedSearchItem<number> | undefined {
  let low = 0;
  let high = items.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const at = items[middle].item;
    if (at === channel) return items[middle];
    if (at < channel) low = middle + 1;
    else high = middle - 1;
  }
  return undefined;
}

function isItem(item: PreparedSearchItem<number> | undefined): item is PreparedSearchItem<number> {
  return !!item;
}

type Title = Record<string, unknown> & { name: string; categoryId?: string; categoryIds?: string[] };

// A whole catalog's names stay packed in its source index; a filtered one
// keeps each visible item's position.
export type CatalogNames = PreparedNameSearchIndex<number> | PackedNameIndex;

export function isPackedNames(names: CatalogNames): names is PackedNameIndex {
  return 'ends' in names;
}

export function rankCatalogNames(
  names: CatalogNames,
  query: string,
  limit: number,
  strict = false,
  byScript = false,
): RankedSearchResult<number> {
  return isPackedNames(names)
    ? rankPackedNamesTopK(names, query, limit, strict)
    : rankPreparedNamesTopK(names, query, limit, strict, byScript);
}

function catalogNameAt(names: CatalogNames, position: number): string {
  if (!isPackedNames(names)) return names.values[position];
  return names.text.slice(position ? names.ends[position - 1] : 0, names.ends[position]);
}

export interface CatalogList {
  items: Title[];
  names: CatalogNames;
  idField: 'streamId' | 'seriesId';
}

// Names compacted between yields, so a large catalog's exact lookup does not
// hold the worker's other messages for long.
const NAME_CHUNK = 2000;

function yieldTurn(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

/** Movies or series for the phone remote and AI search, from a catalog the session holds. */
export async function catalogOp(op: SearchCatalogOp, list: CatalogList, kind: 'movies' | 'series'): Promise<Title[][]> {
  const { items, names, idField } = list;
  switch (op.kind) {
    case 'rank':
      return op.queries.map(query =>
        rankCatalogNames(names, query, op.limit, op.strict).items.map(position => items[position]));
    case 'top':
      return [topRated(items, op.limit)];
    case 'id': {
      for (const item of items) if (String(item[idField]) === op.id) return [[item]];
      return [[]];
    }
    case 'categories':
      return [categoryTitles(op, list, kind).titles];
    case 'exact':
      return [(await exactTitles([list], op.names))[0]];
  }
}

/** A `categories` answer, with how many of its titles lead it by matching a keyword. */
export function categoryTitles(
  op: Extract<SearchCatalogOp, { kind: 'categories' }>,
  list: CatalogList,
  kind: 'movies' | 'series',
): { titles: Title[]; matched: number } {
  const { items, names, idField } = list;
  const ids = kind === 'movies' ? op.movies : op.series;
  const positions = op.order === 'list' ? inList(items, ids) : inCategories(items, ids, idField);
  const index = { items: positions, values: positions.map(position => catalogNameAt(names, position)) };
  const matched = op.keywords.length ? namedBy(index, op.keywords, op.limit).length : 0;
  return { titles: rankNamed(index, op.keywords, true, op.limit).map(position => items[position]), matched };
}

/** Titles named exactly as listed; else, with none, as named without a provider's tags. */
export async function exactTitles(lists: Array<CatalogList | null>, names: string[]): Promise<Title[][]> {
  const listed = await Promise.all(lists.map(list => (list ? namedExactly(list.items, names, compactName) : [])));
  if (listed.some(found => found.length)) return listed;
  return Promise.all(lists.map(list => (list
    ? namedExactly(list.items, names, name => compactName(cleanSearchTitle(name).title))
    : [])));
}

async function namedExactly(items: Title[], names: string[], key: (name: string) => string): Promise<Title[]> {
  const wanted = new Map<string, number>();
  names.forEach((name, position) => { if (name && !wanted.has(name)) wanted.set(name, position); });
  const found: Title[][] = names.map((): Title[] => []);
  for (let position = 0; position < items.length; position++) {
    if (position && position % NAME_CHUNK === 0) await yieldTurn();
    const at = wanted.get(key(items[position].name));
    if (at !== undefined) found[at].push(items[position]);
  }
  return ([] as Title[]).concat(...found);
}

// One pass keeping the best `limit`, ratings read once: a catalog can be large.
function topRated(items: Title[], limit: number): Title[] {
  const kept: Array<{ item: Title; rating: number; year: number }> = [];
  for (const item of items) {
    const entry = { item, rating: parseFloat(String(item.rating ?? '')) || 0, year: Number(item.year) || 0 };
    let position = kept.length;
    while (position > 0 && (kept[position - 1].rating < entry.rating
      || (kept[position - 1].rating === entry.rating && kept[position - 1].year < entry.year))) position -= 1;
    if (position < limit) {
      kept.splice(position, 0, entry);
      if (kept.length > limit) kept.pop();
    }
  }
  return kept.map(entry => entry.item);
}

// In the list's own order.
function inList(items: Title[], ids: string[]): number[] {
  const wanted = new Set(ids);
  const positions: number[] = [];
  for (let position = 0; position < items.length; position++) {
    if (matchesCatalogCategory(items[position], wanted)) positions.push(position);
  }
  return positions;
}

// In the order the categories are given, each in list order, each title once.
function inCategories(items: Title[], ids: string[], idField: string): number[] {
  const order = new Map<string, number>();
  ids.forEach((id, position) => { if (!order.has(id)) order.set(id, position); });
  const buckets: number[][] = ids.map((): number[] => []);
  for (let position = 0; position < items.length; position++) {
    const item = items[position];
    let at = order.get(item.categoryId ?? '');
    if (item.categoryIds) {
      for (const id of item.categoryIds) {
        const candidate = order.get(id);
        if (candidate !== undefined && (at === undefined || candidate < at)) at = candidate;
      }
    }
    if (at !== undefined) buckets[at].push(position);
  }
  const seen = new Set<string>();
  const positions: number[] = [];
  for (const bucket of buckets) {
    for (const position of bucket) {
      const id = String(items[position][idField]);
      if (seen.has(id)) continue;
      seen.add(id);
      positions.push(position);
    }
  }
  return positions;
}
