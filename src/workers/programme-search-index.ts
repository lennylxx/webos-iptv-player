import {
  ALL_CLASSES,
  BoundedHeap,
  classesOf,
  compareScored,
  directScore,
  foldSearchText,
  fuzzyTerm,
  preparedHaveScript,
  prepareSearchDocuments,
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
import { sourceIndexValue, type SourceIndex } from './search-source-index';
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
  matcher(query: string): (programme: number) => boolean;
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
    const folded = foldSearchText(query.trim());
    return programme => !!folded && directScore(this.items[programme], folded, true) !== null;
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

/**
 * Scores the programmes of one guide from its source index, each once however
 * many channels air it. Words are located by offsets, and only once a query
 * needs them: a string per word of a large guide takes hundreds of MB.
 */
class GuideText {
  readonly count: number;
  /** Non-empty fields per programme: the rank its channel's fields start at. */
  readonly filled: Uint8Array;
  private classes: Uint8Array | null = null;
  private tokens: { starts: Uint32Array; lengths: Uint16Array; ends: Uint32Array } | null = null;

  private constructor(private readonly index: SourceIndex) {
    this.count = index.length;
    this.filled = new Uint8Array(this.count);
    for (let slot = 0; slot < index.ends.length; slot++) {
      if (index.ends[slot] > this.startOf(slot)) this.filled[Math.floor(slot / index.fields)]++;
    }
  }

  private static readonly known = new WeakMap<SourceIndex, GuideText>();

  static of(index: SourceIndex): GuideText {
    let text = GuideText.known.get(index);
    if (!text) GuideText.known.set(index, text = new GuideText(index));
    return text;
  }

  /** Every programme's script classes, as one bit each. */
  scriptClasses(): Uint8Array {
    if (!this.classes) {
      const { text, ends, fields } = this.index;
      this.classes = new Uint8Array(this.count);
      for (let programme = 0; programme < this.count; programme++) {
        this.classes[programme] = classesOf(text.slice(this.startOf(programme * fields), ends[(programme + 1) * fields - 1]));
      }
    }
    return this.classes;
  }

  /** Every programme's best direct score, as `directScore` gives its document; NONE without a match. */
  directScores(query: string, strict: boolean): Int32Array {
    const { text, ends, fields } = this.index;
    const scores = new Int32Array(this.count).fill(NONE);
    let slot = 0;
    let at = text.indexOf(query);
    while (at >= 0) {
      while (ends[slot] <= at) slot++;
      const end = ends[slot];
      // The text has no separators: a hit spanning two fields is none.
      if (at + query.length <= end) {
        const start = this.startOf(slot);
        const length = end - start;
        const tier = length === query.length ? 0 : at === start ? 1 : !isLetterOrNumber(text[at - 1]) ? 2 : 3;
        if (!strict || tier < 3) {
          const programme = Math.floor(slot / fields);
          const score = tier * 1000 + this.fieldRank(programme, slot) * 100 + (at - start) * 10 + length;
          if (scores[programme] === NONE || score < scores[programme]) scores[programme] = score;
        }
      }
      at = text.indexOf(query, end);
    }
    return scores;
  }

  /** A programme's best score for one query term, weighted by field; NONE without a match. */
  termScore(programme: number, term: FuzzyTerm): number {
    const { text, ends, fields } = this.index;
    const tokens = this.tokens ?? (this.tokens = this.locateTokens());
    let best = NONE;
    let rank = 0;
    for (let slot = programme * fields; slot < (programme + 1) * fields; slot++) {
      if (ends[slot] === this.startOf(slot)) continue;
      const last = tokens.ends[slot];
      for (let token = slot ? tokens.ends[slot - 1] : 0; token < last; token++) {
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

  private startOf(slot: number): number {
    return slot ? this.index.ends[slot - 1] : 0;
  }

  // A field's place among its programme's non-empty ones.
  private fieldRank(programme: number, slot: number): number {
    let rank = 0;
    for (let other = programme * this.index.fields; other < slot; other++) {
      if (this.index.ends[other] > this.startOf(other)) rank++;
    }
    return rank;
  }

  private locateTokens(): { starts: Uint32Array; lengths: Uint16Array; ends: Uint32Array } {
    const ends = new Uint32Array(this.index.ends.length);
    let starts = new Uint32Array(1024);
    let lengths = new Uint16Array(1024);
    let count = 0;
    forEachLetterNumberToken(this.index.text, this.index.ends, (slot, at, length) => {
      if (count === starts.length) {
        const capacity = Math.ceil(count * 1.5);
        starts = grown(starts, new Uint32Array(capacity));
        lengths = grown(lengths, new Uint16Array(capacity));
      }
      starts[count] = at;
      lengths[count++] = Math.min(length, MAX_TOKEN_LENGTH);
      ends[slot]++;
    });
    for (let slot = 1; slot < ends.length; slot++) ends[slot] += ends[slot - 1];
    return { starts: starts.slice(0, count), lengths: lengths.slice(0, count), ends };
  }
}

interface GuideRuns {
  guides: GuideText[];
  /** Each run's guide, its first programme there, and its first index in the list. */
  guideOf: Uint32Array;
  positions: Uint32Array;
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

  private constructor(private readonly data: GuideRuns, private readonly runs: Uint32Array) {
    let length = 0;
    for (const run of runs) length += data.counts[run];
    this.length = length;
  }

  static from(indexes: SourceIndex[], request: SearchCachedProgrammes, documents: string[][]): GuideProgrammes {
    const total = request.runChannels.length;
    const positions = new Uint32Array(total);
    const firsts = new Uint32Array(total);
    const channelAt = new Uint32Array(total);
    const places = new Map<number, number>();
    const channels: PreparedSearchItem<number>[] = [];
    let first = 0;
    for (let run = 0; run < total; run++) {
      const index = indexes[request.runRecords[run]];
      const channel = request.runChannels[run];
      const document = documents[channel];
      if (!index || !document) throw new SearchCacheError('runs_invalid');
      const lookup = runLookupOf(index);
      const position = lookup.positions.get(request.runIds[run]);
      if (position === undefined || index.runCounts![position] !== request.runCounts[run]) {
        throw new SearchCacheError('record_changed');
      }
      positions[run] = lookup.starts[position];
      firsts[run] = first;
      first += request.runCounts[run];
      let place = places.get(channel);
      if (place === undefined) {
        place = channels.length;
        places.set(channel, place);
        channels.push({ ...prepareSearchDocuments([[document[0], document[1]]], "folded")[0], item: place });
      }
      channelAt[run] = place;
    }
    const programmes = new GuideProgrammes({
      guides: indexes.map(index => GuideText.of(index)),
      guideOf: request.runRecords,
      positions,
      firsts,
      counts: request.runCounts,
      channelOf: request.runChannels,
      channelAt,
      channels,
    }, Uint32Array.from(firsts, (_first, run) => run));
    verifySamples((programme) => {
      if (programme >= programmes.length) return undefined;
      const run = programmes.runOf(programme);
      const index = indexes[request.runRecords[run]];
      const item = positions[run] + programme - firsts[run];
      const document = documents[request.runChannels[run]];
      return [0, 1, 2].map(field => sourceIndexValue(index, item, field)).concat(document[0], document[1]);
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

  matcher(query: string): (programme: number) => boolean {
    const folded = foldSearchText(query.trim());
    if (!folded) return () => false;
    const { guideOf, positions, firsts, channelAt } = this.data;
    const { own, channel } = this.directScores(folded, true);
    return (programme) => {
      const run = this.runOf(programme);
      return channel[channelAt[run]] !== null
        || own[guideOf[run]]![positions[run] + programme - firsts[run]] !== NONE;
    };
  }

  // Ranks as `rankPreparedTopK` ranks each programme's document: its title,
  // category, and description, then its channel's name and group.
  rank(query: string, { limit, fuzzyFill, multilingual, strict, byScript }: FieldRanking): number[] {
    const folded = foldSearchText(query.trim());
    const variants = queryVariants(query, multilingual);
    if (!folded || !variants.length || limit <= 0) return [];
    const { guides, guideOf, positions, firsts, counts, channelAt, channels } = this.data;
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
      const scores = own[guideOf[run]]!;
      const { filled } = guides[guideOf[run]];
      const channelScore = channel[channelAt[run]];
      for (let i = 0; i < counts[run]; i++) {
        const programme = positions[run] + i;
        let score = scores[programme];
        if (channelScore !== null) {
          const shifted = channelScore + filled[programme] * 100;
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
      // Worked out once per programme and channel, however many runs share it.
      const ownTerms = terms.map(() => guides.map((guide, at) => (own[at] ? new Int32Array(guide.count).fill(UNKNOWN) : null)));
      const channelTerms = terms.map(term => channels.map(item => channelTermScore(item, term)));
      for (const run of this.runs) {
        const guide = guides[guideOf[run]];
        const scores = own[guideOf[run]]!;
        const place = channelAt[run];
        if (channel[place] !== null) continue;
        const classes = need ? guide.scriptClasses() : null;
        const channelClasses = need ? itemClasses(channels[place]) : 0;
        for (let i = 0; i < counts[run]; i++) {
          const programme = positions[run] + i;
          if (scores[programme] !== NONE) continue;
          if (classes && ((classes[programme] | channelClasses) & need) !== need) continue;
          let total = 10000;
          for (let term = 0; term < terms.length; term++) {
            const known = ownTerms[term][guideOf[run]]!;
            let best = known[programme];
            if (best === UNKNOWN) best = known[programme] = guide.termScore(programme, terms[term]);
            const channelScore = channelTerms[term][place];
            if (channelScore !== NONE) {
              const shifted = channelScore + guide.filled[programme] * 10;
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
      }
    }
    return heap.sorted().map(value => value.item);
  }

  // Of the guides and channels the visible runs use; a guide none uses is not read.
  private directScores(folded: string, strict: boolean): { own: Array<Int32Array | null>; channel: Array<number | null> } {
    const { guides, guideOf, channels } = this.data;
    const own: Array<Int32Array | null> = guides.map(() => null);
    for (const run of this.runs) {
      const guide = guideOf[run];
      if (!own[guide]) own[guide] = guides[guide].directScores(folded, strict);
    }
    return { own, channel: channels.map(item => directScore(item, folded, strict)) };
  }

  private usedScripts(): number {
    const { guides, guideOf, positions, counts, channelAt, channels } = this.data;
    let used = 0;
    for (const run of this.runs) {
      if (used === ALL_CLASSES) break;
      if (!counts[run]) continue;
      const classes = guides[guideOf[run]].scriptClasses();
      used |= itemClasses(channels[channelAt[run]]);
      for (let i = 0; i < counts[run]; i++) used |= classes[positions[run] + i];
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
