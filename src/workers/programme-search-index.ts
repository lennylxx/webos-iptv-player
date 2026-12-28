import { CONFIG } from '../config';
import {
  ALL_CLASSES,
  BoundedHeap,
  classesOf,
  compareScored,
  directScore,
  foldSearchText,
  fuzzyTerm,
  preparedHaveScript,
  queryVariants,
  rankPreparedTopK,
  SCRIPT_CLASS,
  scriptNeeds,
  tokenScore,
  type FuzzyTerm,
  type PreparedSearchItem,
  type ScoredSearchItem,
} from '../utils/channel-search';
import type { SearchScript } from '../utils/transliterate';
import { forEachLetterNumberToken, isLetterOrNumber } from '../utils/unicode-text';
import { runLookupOf, verifySamples } from './search-cache-documents';
import { SearchCacheError } from './search-cache-reader';
import { sourceText, sourceIndexValue, type SourceIndex } from './search-source-index';
import type { SearchCachedProgrammes } from './tasks';

export interface FieldRanking {
  limit: number;
  fuzzyFill: number;
  multilingual: boolean;
  strict: boolean;
  byScript: boolean;
}

/** A session's programmes as ranking sees them; results are programme indexes. */
export interface ProgrammeList {
  readonly length: number;
  rank(query: string, options: FieldRanking): number[];
  hasScript(script: SearchScript): boolean;
  /** The programmes on channels the mask leaves visible. */
  visible(mask: Uint8Array): ProgrammeList;
  /** Tests a programme for the query as whole words or word starts, without typos. */
  matcher(query: string, candidates: number): (programme: number) => boolean;
}

// The query `rankPreparedTopK` would rank, or null where it ranks nothing.
function rankedQuery(query: string): string | null {
  const folded = foldSearchText(query.trim());
  return folded && queryVariants(query, false).length ? folded : null;
}

/** Programmes the page posted, each a document of its own. */
export class PostedProgrammes implements ProgrammeList {
  constructor(private readonly items: PreparedSearchItem<number>[]) {}

  get length(): number {
    return this.items.length;
  }

  rank(query: string, { limit, fuzzyFill, multilingual, strict, byScript }: FieldRanking): number[] {
    return rankPreparedTopK(this.items, query, limit, fuzzyFill, multilingual, strict, byScript).items;
  }

  hasScript(script: SearchScript): boolean {
    return preparedHaveScript(this.items, script);
  }

  // Posted programmes can't be placed on their channels, so any rule hides all.
  visible(mask: Uint8Array): ProgrammeList {
    return mask.some(Boolean) ? NO_PROGRAMMES : this;
  }

  matcher(query: string): (programme: number) => boolean {
    const folded = rankedQuery(query);
    return programme => folded !== null && directScore(this.items[programme], folded, true) !== null;
  }
}

export const NO_PROGRAMMES: ProgrammeList = new PostedProgrammes([]);

const NONE = -1;
const UNKNOWN = -2;
const MAX_TOKEN_LENGTH = 0xffff;

function grown<T extends Uint32Array | Uint16Array>(from: T, to: T): T {
  to.set(from);
  return to;
}

// Whether a token can score at all, so few are copied out of the guide's text.
function mayScore(term: FuzzyTerm, text: string, at: number, length: number): boolean {
  const { word } = term;
  if (length >= word.length && text.startsWith(word, at)) return true;
  const first = text.charCodeAt(at);
  if (term.synonyms && term.synonyms.has(first)) return true;
  if (!term.typos || Math.abs(length - word.length) > 1) return false;
  // One edit leaves the first two characters sharing one, in place or shifted.
  const second = text.charCodeAt(at + 1);
  const a = word.charCodeAt(0);
  const b = word.charCodeAt(1);
  return first === a || first === b || second === a || second === b;
}

interface Tokens {
  starts: Uint32Array;
  lengths: Uint16Array;
  /** Cumulative token counts in this batch of visible blocks. */
  ends: Uint32Array;
}

/**
 * The guide blocks a program list uses, each one guide channel's programmes,
 * held once however many channels air them. A block reads its text as a
 * slice of the guide's, so only the guide channels the playlist references
 * are scanned. Its programmes are items `firsts[block]` on, one after another.
 * Words are located by offsets, and only once a query needs them: a string
 * per word of a large guide takes hundreds of MB. Everything here goes with
 * the program list, while the guide's index stays.
 */
class GuideBlocks {
  readonly count: number;
  readonly firsts: Uint32Array;
  /** Non-empty fields per item: the rank its channel's fields start at. */
  readonly filled: Uint8Array;
  private readonly bases: Uint32Array;
  readonly order: number[];
  private readonly paged: boolean;
  private readonly ordinal: Uint32Array;
  private batch: number[] = [];
  private lastBlock = -1;
  private lastText = '';
  private classes: Uint8Array | null = null;
  private readonly tokens: Tokens[];
  private readonly tokenFields: Uint32Array;

  constructor(
    private readonly indexes: SourceIndex[],
    private readonly guideOf: Uint32Array,
    private readonly positions: Uint32Array,
    private readonly counts: Uint32Array,
  ) {
    const blocks = guideOf.length;
    this.firsts = new Uint32Array(blocks);
    this.bases = new Uint32Array(blocks);
    this.paged = indexes.some(index => !!index.pages);
    this.order = Array.from({ length: blocks }, (_, i) => i);
    if (this.paged) this.order.sort((a, b) => guideOf[a] - guideOf[b] || positions[a] - positions[b]);
    this.ordinal = new Uint32Array(blocks);
    this.order.forEach((block, i) => { this.ordinal[block] = i; });
    this.tokens = new Array<Tokens>(blocks);
    this.tokenFields = new Uint32Array(blocks);
    let count = 0;
    for (let block = 0; block < blocks; block++) {
      this.firsts[block] = count;
      count += counts[block];
    }
    this.count = count;
    this.filled = new Uint8Array(count);
    for (let block = 0; block < blocks; block++) {
      const { ends, fields } = this.indexOf(block);
      const first = positions[block] * fields;
      const last = (positions[block] + counts[block]) * fields;
      this.bases[block] = first ? ends[first - 1] : 0;
      for (let slot = first; slot < last; slot++) {
        if (ends[slot] > startOf(ends, slot)) this.filled[this.firsts[block] + Math.floor((slot - first) / fields)]++;
      }
    }
  }

  get blocks(): number {
    return this.guideOf.length;
  }

  /** A block's programme's field value, as `sourceIndexValue` reads it. */
  value(block: number, offset: number, field: number): string {
    return sourceIndexValue(this.indexOf(block), this.positions[block] + offset, field);
  }

  /** Every item's script classes, as one bit each. */
  scriptClasses(): Uint8Array {
    if (!this.classes) {
      this.classes = new Uint8Array(this.count);
      for (const block of this.order) {
        const { ends, fields } = this.indexOf(block);
        const text = this.textOf(block);
        const base = this.bases[block];
        for (let offset = 0; offset < this.counts[block]; offset++) {
          const slot = (this.positions[block] + offset) * fields;
          this.classes[this.firsts[block] + offset] = classesOf(
            text.slice(startOf(ends, slot) - base, ends[slot + fields - 1] - base),
          );
        }
      }
    }
    return this.classes;
  }

  /**
   * Each item's best direct score, as `directScore` gives its document, for
   * the blocks `wanted` marks; NONE without a match or outside them.
   */
  directScores(query: string, strict: boolean, wanted: Uint8Array): Int32Array {
    const scores = new Int32Array(this.count).fill(NONE);
    for (const block of this.order) {
      if (!wanted[block]) continue;
      const { ends, fields } = this.indexOf(block);
      const text = this.textOf(block);
      const base = this.bases[block];
      const first = this.positions[block] * fields;
      let slot = first;
      let at = text.indexOf(query);
      while (at >= 0) {
        while (ends[slot] - base <= at) slot++;
        const end = ends[slot] - base;
        // The text has no separators: a hit spanning two fields is none.
        if (at + query.length <= end) {
          const start = startOf(ends, slot) - base;
          const length = end - start;
          const tier = length === query.length ? 0 : at === start ? 1 : !isLetterOrNumber(text[at - 1]) ? 2 : 3;
          if (!strict || tier < 3) {
            const item = this.firsts[block] + Math.floor((slot - first) / fields);
            const score = tier * 1000 + fieldRank(ends, fields, slot) * 100 + (at - start) * 10 + length;
            if (scores[item] === NONE || score < scores[item]) scores[item] = score;
          }
        }
        at = text.indexOf(query, end);
      }
    }
    return scores;
  }

  /** An item's best score for one query term, weighted by field; NONE without a match. */
  termScore(block: number, offset: number, term: FuzzyTerm, wanted: Uint8Array): number {
    const { ends, fields } = this.indexOf(block);
    if (!this.tokens[block]) this.locateTokens(wanted, block);
    const tokens = this.tokens[block];
    const text = this.textOf(block);
    const slot = (this.positions[block] + offset) * fields;
    const item = this.tokenFields[block] + offset * fields;
    let best = NONE;
    let rank = 0;
    for (let field = 0; field < fields; field++) {
      if (ends[slot + field] === startOf(ends, slot + field)) continue;
      const last = tokens.ends[item + field];
      for (let token = item + field ? tokens.ends[item + field - 1] : 0; token < last; token++) {
        const at = tokens.starts[token];
        const length = tokens.lengths[token];
        if (!mayScore(term, text, at, length)) continue;
        const score = tokenScore(term, [text.slice(at, at + length)], 0, 1);
        if (score !== null && (best === NONE || score + rank * 10 < best)) best = score + rank * 10;
      }
      rank++;
    }
    return best;
  }

  private textOf(block: number): string {
    if (this.lastBlock !== block) {
      const index = this.indexOf(block);
      const last = (this.positions[block] + this.counts[block]) * index.fields;
      this.lastText = sourceText(index, this.bases[block], last ? index.ends[last - 1] : 0);
      this.lastBlock = block;
    }
    return this.lastText;
  }

  private indexOf(block: number): SourceIndex {
    return this.indexes[this.guideOf[block]];
  }

  // Share one allocation across newly visible blocks, even across mask changes.
  private locateTokens(wanted: Uint8Array, current: number): void {
    // Drop the previous token offsets as the scan enters the next batch.
    if (this.paged) for (const old of this.batch) delete this.tokens[old];
    let slots = 0;
    const pending: number[] = [];
    const start = this.paged ? this.ordinal[current] : 0;
    for (let i = start; i < this.blocks; i++) {
      const block = this.order[i];
      if (!wanted[block] || this.tokens[block]) continue;
      pending.push(block);
      this.tokenFields[block] = slots;
      slots += this.counts[block] * this.indexOf(block).fields;
      if (this.paged && slots >= 2048) break;
    }
    if (this.paged) this.batch = pending;
    const ends = new Uint32Array(slots);
    let starts = new Uint32Array(1024);
    let lengths = new Uint16Array(1024);
    let count = 0;
    for (const block of pending) {
      const index = this.indexOf(block);
      const fields = index.fields;
      const first = this.positions[block] * fields;
      const item = this.tokenFields[block];
      const blockEnds = index.ends.subarray(first, first + this.counts[block] * fields);
      forEachLetterNumberToken(this.textOf(block), blockEnds, (slot, at, length) => {
        if (count === starts.length) {
          const capacity = Math.ceil(count * 1.5);
          starts = grown(starts, new Uint32Array(capacity));
          lengths = grown(lengths, new Uint16Array(capacity));
        }
        starts[count] = at;
        lengths[count++] = Math.min(length, MAX_TOKEN_LENGTH);
        ends[item + slot]++;
      }, this.bases[block]);
    }
    for (let slot = 1; slot < ends.length; slot++) ends[slot] += ends[slot - 1];
    const tokens = { starts: starts.slice(0, count), lengths: lengths.slice(0, count), ends };
    for (const block of pending) this.tokens[block] = tokens;
  }
}

function startOf(ends: Uint32Array, slot: number): number {
  return slot ? ends[slot - 1] : 0;
}

// A field's place among its programme's non-empty ones.
function fieldRank(ends: Uint32Array, fields: number, slot: number): number {
  let rank = 0;
  for (let other = slot - (slot % fields); other < slot; other++) {
    if (ends[other] > startOf(ends, other)) rank++;
  }
  return rank;
}

interface GuideRuns {
  blocks: GuideBlocks;
  /** Each run's block, and its first index in the list. */
  blockOf: Uint32Array;
  firsts: Uint32Array;
  counts: Uint32Array;
  /** The channel each run belongs to, and its place in `channels`. */
  channelOf: Uint32Array;
  channelAt: Uint32Array;
  /** Each channel's folded name and group, which rank after a programme's own fields. */
  channels: PreparedSearchItem<number>[];
}

/** Programmes read from the guide cache: a run of one guide channel's programmes per playlist channel. */
export class GuideProgrammes implements ProgrammeList {
  readonly length: number;
  private scripts: number | null = null;
  private used: Uint8Array | null = null;

  private constructor(private readonly data: GuideRuns, private readonly runs: Uint32Array) {
    let length = 0;
    for (const run of runs) length += data.counts[run];
    this.length = length;
  }

  static from(
    indexes: SourceIndex[], request: SearchCachedProgrammes, documents: string[][],
    prepared: PreparedSearchItem<number>[],
  ): GuideProgrammes {
    const total = request.runChannels.length;
    const blockOf = new Uint32Array(total);
    const firsts = new Uint32Array(total);
    const channelAt = new Uint32Array(total);
    const blockAt = new Map<number, number>();
    const guideOf: number[] = [];
    const positions: number[] = [];
    const counts: number[] = [];
    const places = new Map<number, number>();
    const channels: PreparedSearchItem<number>[] = [];
    let first = 0;
    for (let run = 0; run < total; run++) {
      const record = request.runRecords[run];
      const index = indexes[record];
      const channel = request.runChannels[run];
      const document = documents[channel];
      if (!index || !document) throw new SearchCacheError('runs_invalid');
      const lookup = runLookupOf(index);
      const position = lookup.positions.get(request.runIds[run]);
      if (position === undefined || index.runCounts![position] !== request.runCounts[run]) {
        throw new SearchCacheError('record_changed');
      }
      // Guide channels number fewer than 2^32 per guide.
      const key = record * 0x100000000 + position;
      let block = blockAt.get(key);
      if (block === undefined) {
        block = guideOf.length;
        blockAt.set(key, block);
        guideOf.push(record);
        positions.push(lookup.starts[position]);
        counts.push(request.runCounts[run]);
      }
      blockOf[run] = block;
      firsts[run] = first;
      first += request.runCounts[run];
      let place = places.get(channel);
      if (place === undefined) {
        place = channels.length;
        places.set(channel, place);
        const entry = prepared[channel];
        // Only channel search matches the original name. Empty fields were skipped during preparation.
        const fields = Number(!!document[0]) + Number(!!document[1]);
        channels.push(entry.values.length === fields ? entry : {
          item: entry.item,
          values: entry.values.slice(0, fields),
          fieldTokens: entry.fieldTokens,
          fieldTokenOffsets: entry.fieldTokenOffsets.slice(0, fields + 1),
        });
      }
      channelAt[run] = place;
    }
    const blocks = new GuideBlocks(
      indexes, Uint32Array.from(guideOf), Uint32Array.from(positions), Uint32Array.from(counts),
    );
    const programmes = new GuideProgrammes({
      blocks,
      blockOf,
      firsts,
      counts: request.runCounts,
      channelOf: request.runChannels,
      channelAt,
      channels,
    }, Uint32Array.from(firsts, (_first, run) => run));
    verifySamples((programme) => {
      if (programme >= programmes.length) return undefined;
      const run = programmes.runOf(programme);
      const offset = programme - firsts[run];
      const document = documents[request.runChannels[run]];
      return [0, 1, 2].map(field => blocks.value(blockOf[run], offset, field)).concat(document[0], document[1]);
    }, request.samples);
    return programmes;
  }

  visible(mask: Uint8Array): ProgrammeList {
    return new GuideProgrammes(this.data, this.runs.filter(run => !mask[this.data.channelOf[run]]));
  }

  hasScript(script: SearchScript): boolean {
    if (this.scripts === null) this.scripts = this.usedScripts();
    return (this.scripts & SCRIPT_CLASS[script]) !== 0;
  }

  matcher(query: string, candidates: number): (programme: number) => boolean {
    const folded = rankedQuery(query);
    if (folded === null || !candidates) return () => false;
    const { blocks, blockOf, firsts, counts, channelAt, channels } = this.data;
    // A native block scan beats slicing each field once candidates are dense.
    if (candidates * CONFIG.SEARCH.SPARSE_CANDIDATE_RATIO >= blocks.count) {
      const { own, channel } = this.directScores(folded, true);
      return (programme) => {
        const run = this.runOf(programme);
        return channel[channelAt[run]] !== null || own[blocks.firsts[blockOf[run]] + programme - firsts[run]] !== NONE;
      };
    }
    let run = -1;
    let channelMatch = false;
    return (programme) => {
      if (run < 0 || programme < firsts[run] || programme >= firsts[run] + counts[run]) {
        run = this.runOf(programme);
        channelMatch = directScore(channels[channelAt[run]], folded, true) !== null;
      }
      if (channelMatch) return true;
      for (let field = 0; field < 3; field++) {
        const value = blocks.value(blockOf[run], programme - firsts[run], field);
        const at = value.indexOf(folded);
        if (at === 0 || (at > 0 && !isLetterOrNumber(value[at - 1]))) return true;
      }
      return false;
    };
  }

  // Ranks as `rankPreparedTopK` ranks each programme's document: its title,
  // category, and description, then its channel's name and group.
  rank(query: string, { limit, fuzzyFill, multilingual, strict, byScript }: FieldRanking): number[] {
    const folded = foldSearchText(query.trim());
    const variants = queryVariants(query, multilingual);
    if (!folded || !variants.length || limit <= 0) return [];
    const { blocks, blockOf, firsts, counts, channelAt } = this.data;
    const { own, channel } = this.directScores(folded, strict);
    const heap = new BoundedHeap<ScoredSearchItem<number>>(limit, compareScored);
    let spare: ScoredSearchItem<number> | undefined;
    const add = (item: number, score: number): void => {
      if (!spare) spare = { item, score, idx: item };
      else {
        spare.item = item;
        spare.score = score;
        spare.idx = item;
      }
      spare = heap.add(spare);
    };
    let matches = 0;
    for (const run of this.runs) {
      const base = blocks.firsts[blockOf[run]];
      const channelScore = channel[channelAt[run]];
      for (let i = 0; i < counts[run]; i++) {
        let score = own[base + i];
        if (channelScore !== null) {
          const shifted = channelScore + blocks.filled[base + i] * 100;
          if (score === NONE || shifted < score) score = shifted;
        }
        if (score === NONE) continue;
        matches++;
        add(firsts[run] + i, score);
      }
    }
    if (matches < fuzzyFill) {
      const terms = variants.map(list => fuzzyTerm(list, strict));
      const need = byScript ? scriptNeeds(folded, variants, strict).fuzzy : 0;
      this.addFuzzy(terms, need, own, channel, add);
    }
    return heap.sorted().map(value => value.item);
  }

  private addFuzzy(terms: FuzzyTerm[], need: number, own: Int32Array, channel: Array<number | null>,
    add: (item: number, score: number) => void): void {
    const { blocks, blockOf, counts, firsts, channelAt, channels } = this.data;
    const wanted = this.usedBlocks();
    const classes = need ? blocks.scriptClasses() : null;
    // Group visible runs by block. The heap breaks ties by original index, not visit order.
    const heads = new Int32Array(blocks.blocks).fill(-1);
    const next = new Int32Array(blockOf.length);
    let largestShared = 0;
    for (const run of this.runs) {
      if (channel[channelAt[run]] !== null) continue;
      const block = blockOf[run];
      next[run] = heads[block];
      if (next[run] !== -1) largestShared = Math.max(largestShared, counts[run]);
      heads[block] = run;
    }
    // Field rank * 10 plus a token score fits in a signed byte. Never truncate the query.
    const rows = Math.floor(CONFIG.SEARCH.FUZZY_SCORE_BYTES / terms.length);
    const scores = new Int8Array(Math.min(rows, largestShared) * terms.length);
    const channelScores = new Int8Array(terms.length);
    const scoreRun = (block: number, run: number, start: number, end: number, shared: boolean) => {
      const entry = channels[channelAt[run]];
      const channelClasses = need ? itemClasses(entry) : 0;
      let known = 0;
      for (let i = start; i < end; i++) {
        const item = blocks.firsts[block] + i;
        if (own[item] !== NONE || (classes && ((classes[item] | channelClasses) & need) !== need)) continue;
        let total = 10000;
        for (let term = 0; term < terms.length; term++) {
          const at = (i - start) * terms.length + term;
          let best = shared ? scores[at] : UNKNOWN;
          if (best === UNKNOWN) {
            best = blocks.termScore(block, i, terms[term], wanted);
            if (shared) scores[at] = best;
          }
          if (term === known) channelScores[known++] = channelTermScore(entry, terms[term]);
          if (channelScores[term] !== NONE) {
            const shifted = channelScores[term] + blocks.filled[item] * 10;
            if (best === NONE || shifted < best) best = shifted;
          }
          if (best === NONE) {
            total = NONE;
            break;
          }
          total += best;
        }
        if (total !== NONE) add(firsts[run] + i, total);
      }
    };
    for (const block of blocks.order) {
      const head = heads[block];
      if (head === -1) continue;
      const count = counts[head];
      const shared = rows > 0 && next[head] !== -1;
      const step = shared ? rows : count;
      for (let start = 0; start < count; start += step) {
        const end = Math.min(count, start + step);
        if (shared) scores.fill(UNKNOWN, 0, (end - start) * terms.length);
        for (let run = head; run !== -1; run = next[run]) {
          scoreRun(block, run, start, end, shared);
        }
      }
    }
  }

  // Of the blocks and channels the visible runs use; a block none uses is not read.
  private directScores(folded: string, strict: boolean): { own: Int32Array; channel: Array<number | null> } {
    const { blocks, channels } = this.data;
    return {
      own: blocks.directScores(folded, strict, this.usedBlocks()),
      channel: channels.map(item => directScore(item, folded, strict)),
    };
  }

  private usedBlocks(): Uint8Array {
    if (!this.used) {
      this.used = new Uint8Array(this.data.blocks.blocks);
      for (const run of this.runs) this.used[this.data.blockOf[run]] = 1;
    }
    return this.used;
  }

  private usedScripts(): number {
    const { blocks, blockOf, counts, channelAt, channels } = this.data;
    let used = 0;
    for (const run of this.runs) {
      if (used === ALL_CLASSES) break;
      if (!counts[run]) continue;
      const classes = blocks.scriptClasses();
      const base = blocks.firsts[blockOf[run]];
      used |= itemClasses(channels[channelAt[run]]);
      for (let i = 0; i < counts[run]; i++) used |= classes[base + i];
    }
    return used;
  }

  // The run that holds a programme, the last of those starting at it or before.
  private runOf(programme: number): number {
    const { firsts } = this.data;
    let low = 0;
    let high = firsts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (firsts[middle] <= programme) low = middle;
      else high = middle - 1;
    }
    return low;
  }
}

function itemClasses(item: PreparedSearchItem<number>): number {
  let classes = 0;
  for (const value of item.values) classes |= classesOf(value);
  return classes;
}

function channelTermScore(item: PreparedSearchItem<number>, term: FuzzyTerm): number {
  let best = NONE;
  for (let field = 0; field < item.values.length; field++) {
    const score = tokenScore(term, item.fieldTokens, item.fieldTokenOffsets[field], item.fieldTokenOffsets[field + 1]);
    if (score !== null && (best === NONE || score + field * 10 < best)) best = score + field * 10;
  }
  return best;
}
