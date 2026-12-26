import type { ParsedEpg, Programme, EpgChannel } from '../types';
import { createLogger } from '../utils/logger';

const log = createLogger('XMLTV');
const DAY_MS = 24 * 60 * 60 * 1000;
const BUFFER_COMPACT_THRESHOLD = 256 * 1024;
const MAX_RETAINED_DISPLAY_NAMES = 4;
const MAX_CACHED_TIMESTAMPS = 512;
const TIMESTAMP_WINDOW = 64;
const TIMESTAMP_PROBES = 5;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Worker messages already carry arrays. Build the parser's mutable ID sets
// directly from them instead of making an intermediate set for each one.
export interface XMLTVStreamOptions {
  nowMs?: number;
  /** Keep only these XMLTV channel ids (plus any matched by `channelNames`). */
  channelIds?: ReadonlySet<string> | readonly string[];
  /** Lowercased display names that also select a channel, for id-less playlists. */
  channelNames?: ReadonlySet<string>;
  /** Retain lightweight channel metadata while still filtering programme arrays. */
  retainChannelCatalog?: boolean;
  /** Stop retaining programmes past this many; unlimited when absent. */
  maxProgrammes?: number;
  /** Past the ceiling the programmes nearest now stay; one that ended
   *  counts this many times as far as one starting as long ahead (1). */
  pastWeight?: number;
  /** Keep program catch-up ids only for these channels (ids, and lowercased
   *  display names as in `channelNames`); every channel's when both are absent. */
  catchupIdChannelIds?: ReadonlySet<string> | readonly string[];
  catchupIdChannelNames?: ReadonlySet<string>;
}

export interface XMLTVParseOptions extends XMLTVStreamOptions {
  paged?: boolean;
  channelIds?: ReadonlySet<string>;
  catchupIdChannelIds?: ReadonlySet<string>;
}

export interface XMLTVRecordSink {
  channel(id: string, channel: EpgChannel): void;
  programme(id: string, programme: Programme): void;
  /** Takes back, to make room under the ceiling, the programme at this
   *  position among those given for the channel. */
  evict(id: string, position: number): void;
}

const TRIM_HOLES = 32;

// Per-channel programme lists that give a programme back by its position,
// freeing it at once, when a full guide makes room for a nearer one.
export class ProgrammeLists {
  private readonly lists: Record<string, Array<Programme | undefined>> = {};
  private readonly trimmed = new Map<string, number>();
  private readonly holed = new Set<string>();

  add(id: string, programme: Programme): void {
    (this.lists[id] ?? (this.lists[id] = [])).push(programme);
  }

  remove(id: string, position: number): void {
    const list = this.lists[id];
    const offset = this.trimmed.get(id) ?? 0;
    list[position - offset] = undefined;
    this.holed.add(id);
    // The oldest go first in a feed sorted by time; trimming them keeps the
    // holes bounded.
    let lead = 0;
    while (lead < list.length && lead < TRIM_HOLES && list[lead] === undefined) lead++;
    if (lead === TRIM_HOLES || lead === list.length) {
      list.splice(0, lead);
      this.trimmed.set(id, offset + lead);
    }
  }

  finish(): Record<string, Programme[]> {
    const programmes: Record<string, Programme[]> = {};
    for (const id in this.lists) {
      const list = this.lists[id];
      const kept = this.holed.has(id)
        ? list.filter((programme): programme is Programme => programme !== undefined)
        : list as Programme[];
      if (kept.length) programmes[id] = kept;
    }
    return programmes;
  }
}

export interface XMLTVParseStats {
  channelsSeen: number;
  channelsKept: number;
  programmesSeen: number;
  /** Programmes admitted by the channel filter, before date/range checks. */
  programmesMatched: number;
  programmesKept: number;
  skippedDate: number;
  skippedRange: number;
  skippedFilter: number;
  /** Dropped, or given back to make room, because `maxProgrammes` was reached. */
  droppedBudget: number;
  malformed: number;
  /** The feed ended before its closing </tv>: cut off, or never closed. */
  incomplete: boolean;
  /** Set when the ceiling dropped programmes: none starting later was kept,
   *  so the guide runs out by then at the latest. */
  keptUntil?: number;
}

interface ElementRange {
  tagStart: number;
  tagEnd: number;
  bodyStart: number;
  bodyEnd: number;
  elementEnd: number;
}

function emptyRange(): ElementRange {
  return { tagStart: 0, tagEnd: 0, bodyStart: 0, bodyEnd: 0, elementEnd: 0 };
}

interface ParsedTimestamp {
  time: number;
  offsetMinutes: number | null;
}

interface ProgrammeAttributes {
  channelId: string | undefined;
  start: string | undefined;
  stop: string | undefined;
  catchupId: string | undefined;
}

export class XMLTVStreamParser {
  readonly stats: XMLTVParseStats = {
    channelsSeen: 0,
    channelsKept: 0,
    programmesSeen: 0,
    programmesMatched: 0,
    programmesKept: 0,
    skippedDate: 0,
    skippedRange: 0,
    skippedFilter: 0,
    droppedBudget: 0,
    malformed: 0,
    incomplete: false,
  };

  private buffer = '';
  private cursor = 0;
  private readonly element = emptyRange();
  private readonly child = emptyRange();
  private readonly displayNames: string[] = [];
  private ended = false;
  private rootClosed = false;
  private readonly channels: Record<string, EpgChannel> = {};
  private readonly lists = new ProgrammeLists();
  private programmes: Record<string, Programme[]> = {};
  private readonly lastStartByChannel = new Map<string, number>();
  private readonly unsortedChannels = new Set<string>();
  private readonly rejectedIds = new Set<string>();
  private readonly programmesBeforeDeclaration = new Set<string>();
  // One copy of each kept channel id: a sliced id would pin the XML buffer
  // it came from for as long as any of its programmes is kept.
  private readonly channelIdCopies = new Map<string, string>();
  private readonly slots = new Map<string, ParsedTimestamp>();
  private slotChecks = 0;
  private slotHits = 0;
  private slotBackoff = false;
  private previousStopText: string | undefined;
  private previousStop: ParsedTimestamp | null = null;
  /** Ids the filter accepts: the configured ids plus name-matched channels. */
  private readonly acceptedIds: Set<string> | null;
  private readonly minTime: number;
  private readonly maxTime: number;
  private readonly maxProgrammes: number;
  private readonly pastWeight: number;
  private readonly nowMs: number;
  // Under a ceiling, every kept programme by its distance from now, as a
  // max-heap, so a full guide gives back the farthest first. A programme
  // given to the sink has its position; one kept after the guide first
  // filled waits as its raw body, built only if it is still kept at finish.
  private kept: KeptProgramme[] = [];
  // The heap's distances, read on every comparison, kept apart from the entries.
  private keptDistances = new Float64Array(0);
  // Until the guide first fills nothing can be given back, so the heap is
  // built only then, from these.
  private readonly fillDistances: number[] = [];
  private readonly fillIds: string[] = [];
  private filled = false;
  private pendingSeq = 0;
  // Channels whose program catch-up ids are kept; null keeps every channel's.
  private readonly catchupIdChannels: Set<string> | null;
  private readonly readsCatchupIds: boolean;
  private tzOffsetMinutes: number | null = null;
  private sourceName: string | undefined;

  constructor(
    private readonly options: XMLTVStreamOptions = {},
    private readonly sink?: XMLTVRecordSink,
  ) {
    const now = options.nowMs ?? Date.now();
    this.nowMs = now;
    this.minTime = now - 7 * DAY_MS;
    this.maxTime = now + 7 * DAY_MS;
    this.maxProgrammes = options.maxProgrammes ?? Number.POSITIVE_INFINITY;
    this.pastWeight = options.pastWeight ?? 1;
    const { channelIds, channelNames } = options;
    const ids = new Set(channelIds ?? []);
    this.acceptedIds = ids.size || channelNames?.size ? ids : null;
    const { catchupIdChannelIds, catchupIdChannelNames } = options;
    const limited = !!catchupIdChannelIds || !!catchupIdChannelNames;
    this.catchupIdChannels = limited ? new Set(catchupIdChannelIds ?? []) : null;
    this.readsCatchupIds = !limited
      || (this.catchupIdChannels?.size ?? 0) > 0
      || (catchupIdChannelNames?.size ?? 0) > 0;
  }

  write(chunk: string): void {
    if (this.ended) throw new Error('Cannot write XMLTV after finish');
    if (!chunk) return;
    this.buffer += chunk;
    this.drain(false);
  }

  finish(): ParsedEpg {
    if (this.ended) throw new Error('XMLTV parser already finished');
    this.ended = true;
    this.drain(true);
    // When the farthest kept programme ended long ago (a stale feed, deep
    // catch-up), this lies well past the guide's real end; the refresh
    // schedule then comes first.
    if (this.stats.droppedBudget && this.kept.length) this.stats.keptUntil = this.nowMs + this.keptDistances[0];
    this.givePending();
    this.fillDistances.length = 0;
    this.fillIds.length = 0;
    this.stats.incomplete = !this.rootClosed;
    if (!this.sink) {
      this.programmes = this.lists.finish();
      this.sortUnorderedProgrammes();
    }
    this.logStats();
    this.buffer = '';
    this.cursor = 0;
    return {
      channels: this.channels,
      programmes: this.programmes,
      ...(this.options.retainChannelCatalog ? { channelCatalogComplete: true } : {}),
      sourceName: this.sourceName,
      tzOffsetMinutes: this.tzOffsetMinutes,
    };
  }

  needsOrderRetry(): boolean {
    if (!this.acceptedIds) return false;
    for (const id of this.programmesBeforeDeclaration) {
      if (this.acceptedIds.has(id)) return true;
    }
    return false;
  }

  acceptedChannelIds(): ReadonlySet<string> {
    return this.acceptedIds ?? new Set();
  }

  /** The options an order retry parses with: the channels found by name,
   *  for programmes and for catch-up ids, known up front. */
  retryOptions(options: XMLTVStreamOptions): XMLTVParseOptions {
    return {
      ...options,
      channelIds: this.acceptedChannelIds(),
      catchupIdChannelIds: this.catchupIdChannels ?? undefined,
    };
  }

  private drain(final: boolean): void {
    while (true) {
      const name = this.findNextElement(final);
      if (!name) break;
      if (name === 'channel') this.handleChannel(this.element);
      else this.handleProgramme(this.element);
      this.cursor = this.element.elementEnd;
      if (this.cursor >= BUFFER_COMPACT_THRESHOLD) this.compact();
    }
    // Neither a display name nor a timestamp slice should pin the input block.
    this.displayNames.length = 0;
    this.previousStopText = undefined;
    this.previousStop = null;
    if (this.cursor > 0 && (final || this.cursor >= BUFFER_COMPACT_THRESHOLD)) {
      this.compact();
    }
    if (final && this.buffer.trim()) this.stats.malformed++;
  }

  private findNextElement(final: boolean): 'channel' | 'programme' | null {
    while (true) {
      const tagStart = this.buffer.indexOf('<', this.cursor);
      if (tagStart === -1) {
        if (final) this.cursor = this.buffer.length;
        else this.cursor = Math.max(this.cursor, this.buffer.length - 10);
        return null;
      }

      if (this.buffer.startsWith('<!--', tagStart)) {
        const end = this.buffer.indexOf('-->', tagStart + 4);
        if (end === -1) return this.incomplete(final);
        this.cursor = end + 3;
        continue;
      }
      if (this.buffer.startsWith('<?', tagStart)) {
        const end = this.buffer.indexOf('?>', tagStart + 2);
        if (end === -1) return this.incomplete(final);
        this.cursor = end + 2;
        continue;
      }
      if (this.buffer.startsWith('<!', tagStart)) {
        const end = findDeclarationEnd(this.buffer, tagStart + 2);
        if (end === -1) return this.incomplete(final);
        this.cursor = end + 1;
        continue;
      }

      const tagEnd = findTagEnd(this.buffer, tagStart + 1);
      if (tagEnd === -1) return this.incomplete(final);
      const name = readTagName(this.buffer, tagStart + 1, tagEnd);
      if (name !== 'channel' && name !== 'programme') {
        // A closing </tv>, or an empty guide's self-closing <tv/>, ends the feed.
        if (name === 'tv' && (this.buffer.charCodeAt(tagStart + 1) === 47
          || isSelfClosing(this.buffer, tagStart, tagEnd))) this.rootClosed = true;
        if (name === 'tv' && this.sourceName === undefined) {
          this.sourceName = readAttribute(
            this.buffer,
            'source-info-name',
            tagStart + 1,
            tagEnd + 1,
          )?.trim() || readAttribute(
            this.buffer,
            'generator-info-name',
            tagStart + 1,
            tagEnd + 1,
          )?.trim() || undefined;
        }
        this.cursor = tagEnd + 1;
        continue;
      }

      return readElementRange(this.buffer, name, tagStart, tagEnd, this.element)
        ? name : this.incomplete(final);
    }
  }

  private incomplete(final: boolean): null {
    if (final) {
      this.stats.malformed++;
      this.cursor = this.buffer.length;
    }
    return null;
  }

  private handleChannel(element: ElementRange): void {
    this.stats.channelsSeen++;
    const rawId = readAttribute(
      this.buffer,
      'id',
      element.tagStart + 1,
      element.tagEnd + 1,
    );
    if (!rawId) {
      this.stats.malformed++;
      return;
    }
    const id = copyString(rawId);
    const body = this.buffer.slice(element.bodyStart, element.bodyEnd);
    const displayNames = this.displayNames;
    let count = 0;
    let cursor = 0;
    while (cursor < body.length && findChildElement(body, 'display-name', cursor, this.child)) {
      const text = readRangeText(body, this.child);
      if (text) displayNames[count++] = text;
      cursor = this.child.elementEnd;
    }
    if (displayNames.length !== count) displayNames.length = count;
    if (this.acceptedIds && !this.acceptedIds.has(id)) {
      const names = this.options.channelNames;
      if (!names?.size || !displayNames.some((value) => names.has(value.toLowerCase()))) {
        // Only rejected IDs can be skipped later and mistaken for out-of-order programmes.
        if (names?.size) this.rejectedIds.add(id);
        this.stats.skippedFilter++;
        if (!this.options.retainChannelCatalog) return;
      } else {
        this.acceptedIds.add(id);
      }
    }
    const catchupNames = this.options.catchupIdChannelNames;
    if (this.catchupIdChannels && catchupNames?.size
      && displayNames.some((value) => catchupNames.has(value.toLowerCase()))) {
      this.catchupIdChannels.add(id);
    }
    const icon = copyString(readElementAttribute(body, 'icon', 'src', this.child) ?? '');
    const channel: EpgChannel = { name: id, icon };
    if (displayNames.length === 1) {
      channel.name = detachedText(displayNames[0]);
    } else if (displayNames.length > 1) {
      const names = copyStrings(retainDisplayNames(displayNames, this.options.channelNames));
      channel.name = names[0];
      channel.aliases = names.slice(1);
    }
    if (this.sink) this.sink.channel(id, channel);
    else this.channels[id] = channel;
    this.stats.channelsKept++;
  }

  private timestamp(value: string | undefined): ParsedTimestamp | null {
    if (!value || value.length > 32) return parseTimestamp(value);
    if (this.slotBackoff && this.slotChecks < TIMESTAMP_WINDOW) {
      this.slotChecks++;
      // A long schedule still shares adjacent boundaries between cache probes.
      return value === this.previousStopText ? this.previousStop : parseTimestamp(value);
    }
    const known = this.slots.get(value);
    if (this.slots.size < MAX_CACHED_TIMESTAMPS) {
      if (known) return known;
      const parsed = parseTimestamp(value);
      if (parsed) this.slots.set(copyString(value), parsed);
      return parsed;
    }
    // Skip a window, then probe an odd number of slots to vary the sample
    // position across repeating schedules. Resume at a 25% hit rate.
    if (known) this.slotHits++;
    if (++this.slotChecks === TIMESTAMP_WINDOW + (this.slotBackoff ? TIMESTAMP_PROBES : 0)) {
      this.slotBackoff = this.slotHits * 4 < (this.slotBackoff ? TIMESTAMP_PROBES : TIMESTAMP_WINDOW);
      this.slotChecks = 0;
      this.slotHits = 0;
    }
    return known ?? parseTimestamp(value);
  }

  private handleProgramme(element: ElementRange): void {
    this.stats.programmesSeen++;
    const attributes = readProgrammeAttributes(
      this.buffer,
      element.tagStart + 1,
      element.tagEnd + 1,
      this.acceptedIds,
      this.readsCatchupIds,
    );
    const channelId = attributes.channelId;
    if (!channelId) {
      this.stats.malformed++;
      return;
    }
    if (this.acceptedIds && !this.acceptedIds.has(channelId)) {
      if (this.options.channelNames?.size && !this.rejectedIds.has(channelId)
          && !this.programmesBeforeDeclaration.has(channelId)) {
        this.programmesBeforeDeclaration.add(copyString(channelId));
      }
      this.stats.skippedFilter++;
      return;
    }
    this.stats.programmesMatched++;

    const start = this.timestamp(attributes.start);
    const stop = this.timestamp(attributes.stop);
    this.previousStopText = attributes.stop;
    this.previousStop = stop;
    if (!start || !stop) {
      this.stats.skippedDate++;
      return;
    }
    if (stop.time < this.minTime || start.time > this.maxTime) {
      this.stats.skippedRange++;
      return;
    }
    if (this.tzOffsetMinutes === null && start.offsetMinutes !== null) {
      this.tzOffsetMinutes = start.offsetMinutes;
    }
    // Checked before the body is sliced and read: past the ceiling a
    // programme that makes no room costs nothing but a counter, so the
    // channel catalog and the statistics still come out complete.
    const distance = this.distanceFromNow(start.time, stop.time);
    if (this.stats.programmesKept >= this.maxProgrammes) {
      const farthest = this.kept[0];
      if (!farthest || this.keptDistances[0] <= distance) {
        this.stats.droppedBudget++;
        return;
      }
      this.giveBack(farthest);
    }

    const keptCatchupId = attributes.catchupId
      && (!this.catchupIdChannels || this.catchupIdChannels.has(channelId))
      ? attributes.catchupId
      : '';
    const id = this.keptChannelId(channelId);
    if (this.filled) {
      // A full guide may give this one back before the feed ends, so only
      // the raw text its programme is built from is copied now.
      this.stats.programmesKept++;
      this.keptDistances[0] = distance;
      this.kept[0] = {
        id,
        position: -1,
        seq: this.pendingSeq++,
        start: start.time,
        stop: stop.time,
        raw: rawProgrammeText(this.buffer.slice(element.bodyStart, element.bodyEnd)),
        catchupId: copyString(keptCatchupId),
      };
      this.siftDown();
      return;
    }
    const programme = buildProgramme(
      start.time,
      stop.time,
      this.buffer.slice(element.bodyStart, element.bodyEnd),
      keptCatchupId,
    );
    this.giveProgramme(id, programme);
    this.stats.programmesKept++;
    if (this.maxProgrammes !== Number.POSITIVE_INFINITY) {
      this.fillDistances.push(distance);
      this.fillIds.push(id);
      if (this.stats.programmesKept >= this.maxProgrammes) this.fill();
    }
  }

  private keptChannelId(id: string): string {
    let copy = this.channelIdCopies.get(id);
    if (copy === undefined) {
      copy = copyString(id);
      this.channelIdCopies.set(copy, copy);
    }
    return copy;
  }

  private giveProgramme(channelId: string, programme: Programme): void {
    const start = programme.start.getTime();
    const previousStart = this.lastStartByChannel.get(channelId);
    if (previousStart !== undefined && start < previousStart) {
      this.unsortedChannels.add(channelId);
    }
    this.lastStartByChannel.set(channelId, start);
    if (this.sink) this.sink.programme(channelId, programme);
    else this.lists.add(channelId, programme);
  }

  // The programmes still kept that waited as raw bodies, in feed order.
  private givePending(): void {
    const pending = this.kept.filter(entry => entry.raw !== null);
    this.kept.length = 0;
    this.keptDistances = new Float64Array(0);
    pending.sort((a, b) => a.seq - b.seq);
    for (const entry of pending) {
      const raw = entry.raw!;
      const programme = typeof raw === 'string'
        ? buildProgramme(entry.start, entry.stop, raw, entry.catchupId)
        : buildProgrammeFromRaw(entry.start, entry.stop, raw, entry.catchupId);
      // Its raw text goes as its programme is built, so the two never all
      // coexist.
      entry.raw = null;
      this.giveProgramme(entry.id, programme);
    }
  }

  // Airing is 0; an ended programme is as far as it ended ago, weighted,
  // and an upcoming one as far as it starts ahead.
  private distanceFromNow(start: number, stop: number): number {
    if (stop <= this.nowMs) return (this.nowMs - stop) * this.pastWeight;
    return start > this.nowMs ? start - this.nowMs : 0;
  }

  // A full guide gives its farthest programme back for a nearer one, so a
  // feed sorted by time keeps what airs now and a feed sorted by channel
  // reaches its last channels, without a second pass over the feed. The
  // nearer one takes its place at the top of the heap.
  private giveBack(farthest: KeptProgramme): void {
    if (farthest.position >= 0) {
      if (this.sink) this.sink.evict(farthest.id, farthest.position);
      else this.lists.remove(farthest.id, farthest.position);
    }
    this.stats.programmesKept--;
    this.stats.droppedBudget++;
  }

  private fill(): void {
    this.filled = true;
    // Each was given to the sink in feed order, so its position is how many
    // of its channel came before it.
    const given = new Map<string, number>();
    const kept = this.fillIds.map((id): KeptProgramme => {
      const position = given.get(id) ?? 0;
      given.set(id, position + 1);
      return { id, position, seq: 0, start: 0, stop: 0, raw: null, catchupId: '' };
    });
    this.keptDistances = Float64Array.from(this.fillDistances);
    this.fillDistances.length = 0;
    this.fillIds.length = 0;
    this.kept = kept;
    for (let index = (kept.length >> 1) - 1; index >= 0; index--) this.siftDown(index);
  }

  private siftDown(from = 0): void {
    const kept = this.kept;
    const distances = this.keptDistances;
    const length = kept.length;
    const entry = kept[from];
    const distance = distances[from];
    let index = from;
    for (;;) {
      const left = index * 2 + 1;
      if (left >= length) break;
      const right = left + 1;
      const child = right < length && distances[right] > distances[left] ? right : left;
      if (distances[child] <= distance) break;
      kept[index] = kept[child];
      distances[index] = distances[child];
      index = child;
    }
    kept[index] = entry;
    distances[index] = distance;
  }

  private sortUnorderedProgrammes(): void {
    for (const id of this.unsortedChannels) {
      const list = this.programmes[id];
      // A full guide may have given back every programme of the channel.
      if (!list) continue;
      const ordered = list.map((programme, index) => ({ programme, index }));
      ordered.sort((a, b) =>
        a.programme.start.getTime() - b.programme.start.getTime() || a.index - b.index);
      for (let i = 0; i < ordered.length; i++) list[i] = ordered[i].programme;
    }
  }

  private compact(): void {
    this.buffer = this.buffer.slice(this.cursor);
    this.cursor = 0;
  }

  private logStats(): void {
    log.info(`Parsed ${String(this.stats.channelsKept)} channel elements, `
      + `${String(this.stats.programmesSeen)} programme elements`);
    if (this.stats.skippedDate) {
      log.warn(`Skipped ${String(this.stats.skippedDate)} programmes with unparseable dates`);
    }
    if (this.stats.skippedRange) {
      log.info(`Skipped ${String(this.stats.skippedRange)} programmes outside time range`);
    }
    if (this.stats.skippedFilter) {
      log.info(`Skipped ${String(this.stats.skippedFilter)} elements outside the channel filter`);
    }
    if (this.stats.droppedBudget) {
      log.warn(
        'Retention ceiling reached; the programmes farthest from now were dropped',
        'event=epg.budget.exhausted',
        `kept=${String(this.stats.programmesKept)}`,
        `dropped=${String(this.stats.droppedBudget)}`,
      );
    }
    if (this.stats.malformed) {
      log.warn(`Skipped ${String(this.stats.malformed)} malformed XMLTV elements`);
    }
    log.info(`Loaded programmes for ${String(Object.keys(this.programmes).length)} channels`);
  }
}

export function parseXMLTVWithStats(
  xmlString: string,
  options: XMLTVParseOptions = {},
): { data: ParsedEpg; stats: XMLTVParseStats } {
  const parser = new XMLTVStreamParser(options);
  parser.write(xmlString);
  let data = parser.finish();
  if (!parser.needsOrderRetry()) return { data, stats: parser.stats };

  const retry = new XMLTVStreamParser(parser.retryOptions(options));
  retry.write(xmlString);
  data = retry.finish();
  return { data, stats: retry.stats };
}

function retainDisplayNames(
  displayNames: string[],
  matchedNames: ReadonlySet<string> | undefined,
): string[] {
  const retained = displayNames.slice(0, MAX_RETAINED_DISPLAY_NAMES);
  if (!matchedNames?.size) return retained;
  for (let i = MAX_RETAINED_DISPLAY_NAMES; i < displayNames.length; i++) {
    const value = displayNames[i];
    if (matchedNames.has(value.toLowerCase())) retained.push(value);
  }
  return retained;
}

function readTagName(value: string, start: number, end: number): 'channel' | 'programme' | 'tv' | null {
  let cursor = start;
  if (value[cursor] === '/') cursor++;
  while (cursor < end && isSpace(value.charCodeAt(cursor))) cursor++;
  const nameStart = cursor;
  while (cursor < end && isNameChar(value.charCodeAt(cursor))) cursor++;
  switch (cursor - nameStart) {
    case 7: return nameMatches(value, nameStart, 'channel') ? 'channel' : null;
    case 9: return nameMatches(value, nameStart, 'programme') ? 'programme' : null;
    case 2: return nameMatches(value, nameStart, 'tv') ? 'tv' : null;
    default: return null;
  }
}

function findTagEnd(value: string, start: number): number {
  for (let i = start; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 34 || code === 39) {
      i = value.indexOf(code === 34 ? '"' : "'", i + 1);
      if (i === -1) return -1;
    } else if (code === 62) {
      return i;
    }
  }
  return -1;
}

function findDeclarationEnd(value: string, start: number): number {
  let quote = 0;
  let brackets = 0;
  for (let i = start; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (quote) {
      if (code === quote) quote = 0;
    } else if (code === 34 || code === 39) {
      quote = code;
    } else if (code === 91) {
      brackets++;
    } else if (code === 93 && brackets) {
      brackets--;
    } else if (code === 62 && brackets === 0) {
      return i;
    }
  }
  return -1;
}

// Both the outer scanner and the child scanner can reuse the same bounds
// across records; no closing-tag object needs to survive the scan.
function readElementRange(
  value: string,
  name: string,
  tagStart: number,
  tagEnd: number,
  range: ElementRange,
): ElementRange | null {
  range.tagStart = tagStart;
  range.tagEnd = tagEnd;
  if (isSelfClosing(value, tagStart, tagEnd)) {
    range.bodyStart = range.bodyEnd = tagEnd;
    range.elementEnd = tagEnd + 1;
    return range;
  }
  const needle = name === 'channel' ? '</channel' : name === 'programme' ? '</programme'
    : name === 'display-name' ? '</display-name' : `</${name}`;
  let cursor = tagEnd + 1;
  while (true) {
    const closeStart = value.indexOf(needle, cursor);
    if (closeStart === -1) return null;
    const afterName = closeStart + needle.length;
    const code = value.charCodeAt(afterName);
    if (code === 62 || isSpace(code)) {
      const closeEnd = findTagEnd(value, afterName);
      if (closeEnd === -1) return null;
      range.bodyStart = tagEnd + 1;
      range.bodyEnd = closeStart;
      range.elementEnd = closeEnd + 1;
      return range;
    }
    cursor = afterName;
  }
}

function isSelfClosing(value: string, start: number, end: number): boolean {
  let cursor = end - 1;
  while (cursor > start && isSpace(value.charCodeAt(cursor))) cursor--;
  return value.charCodeAt(cursor) === 47;
}

function readAttribute(
  value: string,
  target: string,
  start = 1,
  end = value.length,
): string | undefined {
  let cursor = start;
  while (cursor < end) {
    while (cursor < end && isSpace(value.charCodeAt(cursor))) cursor++;
    const nameStart = cursor;
    while (cursor < end && isNameChar(value.charCodeAt(cursor))) cursor++;
    if (cursor === nameStart) {
      cursor++;
      continue;
    }
    const matches = cursor - nameStart === target.length && nameMatches(value, nameStart, target);
    while (cursor < end && isSpace(value.charCodeAt(cursor))) cursor++;
    if (value.charCodeAt(cursor) !== 61) continue;
    cursor++;
    while (cursor < end && isSpace(value.charCodeAt(cursor))) cursor++;
    const quote = value.charCodeAt(cursor);
    if (quote !== 34 && quote !== 39) continue;
    const valueStart = ++cursor;
    while (cursor < end && value.charCodeAt(cursor) !== quote) cursor++;
    if (matches) {
      return decodeEntities(value.slice(valueStart, cursor));
    }
    cursor++;
  }
  return undefined;
}

const ATTRIBUTE_CHANNEL = 1;
const ATTRIBUTE_START = 2;
const ATTRIBUTE_STOP = 3;
const ATTRIBUTE_CATCHUP_ID = 4;

function nameMatches(value: string, from: number, name: string): boolean {
  for (let i = 0; i < name.length; i++) {
    if (value.charCodeAt(from + i) !== name.charCodeAt(i)) return false;
  }
  return true;
}

// Which programme attribute a name is, without slicing it out of the buffer.
function programmeAttribute(value: string, from: number, to: number): number {
  switch (to - from) {
    case 7: return nameMatches(value, from, 'channel') ? ATTRIBUTE_CHANNEL : 0;
    case 5: return nameMatches(value, from, 'start') ? ATTRIBUTE_START : 0;
    case 4: return nameMatches(value, from, 'stop') ? ATTRIBUTE_STOP : 0;
    case 10: return nameMatches(value, from, 'catchup-id') ? ATTRIBUTE_CATCHUP_ID : 0;
    default: return 0;
  }
}

function readProgrammeAttributes(
  value: string,
  start: number,
  end: number,
  acceptedIds: ReadonlySet<string> | null,
  readsCatchupId: boolean,
): ProgrammeAttributes {
  const result: ProgrammeAttributes = {
    channelId: undefined,
    start: undefined,
    stop: undefined,
    catchupId: undefined,
  };
  let cursor = start;
  let remaining = readsCatchupId ? 4 : 3;
  while (cursor < end && remaining > 0) {
    while (cursor < end && isSpace(value.charCodeAt(cursor))) cursor++;
    const nameStart = cursor;
    while (cursor < end && isNameChar(value.charCodeAt(cursor))) cursor++;
    if (cursor === nameStart) {
      cursor++;
      continue;
    }
    let kind = programmeAttribute(value, nameStart, cursor);
    if (kind === ATTRIBUTE_CATCHUP_ID && !readsCatchupId) kind = 0;
    while (cursor < end && isSpace(value.charCodeAt(cursor))) cursor++;
    if (value.charCodeAt(cursor) !== 61) continue;
    cursor++;
    while (cursor < end && isSpace(value.charCodeAt(cursor))) cursor++;
    const quote = value.charCodeAt(cursor);
    if (quote !== 34 && quote !== 39) continue;
    const valueStart = ++cursor;
    cursor = value.indexOf(quote === 34 ? '"' : "'", valueStart);
    if (cursor < 0 || cursor > end) cursor = end;
    if (kind) {
      const attributeValue = decodeEntities(value.slice(valueStart, cursor));
      if (kind === ATTRIBUTE_CHANNEL) {
        if (result.channelId === undefined) remaining--;
        result.channelId = attributeValue;
        if (acceptedIds && !acceptedIds.has(attributeValue)) return result;
      } else if (kind === ATTRIBUTE_START) {
        if (result.start === undefined) remaining--;
        result.start = attributeValue;
      } else if (kind === ATTRIBUTE_STOP) {
        if (result.stop === undefined) remaining--;
        result.stop = attributeValue;
      } else {
        if (result.catchupId === undefined) remaining--;
        result.catchupId = attributeValue;
      }
    }
    cursor++;
  }
  return result;
}

function readElementText(body: string, target: string): string {
  const range = findChildElement(body, target);
  if (!range) return '';
  return readRangeText(body, range);
}

function readRangeText(body: string, range: ElementRange): string {
  let cursor = range.bodyStart;
  let plainStart = cursor;
  let result = '';
  while (cursor < range.bodyEnd) {
    const markup = body.indexOf('<', cursor);
    if (markup === -1 || markup >= range.bodyEnd) break;
    result += decodeEntities(body.slice(plainStart, markup));
    if (body.startsWith('<![CDATA[', markup)) {
      const markupEnd = body.indexOf(']]>', markup + 9);
      if (markupEnd === -1 || markupEnd > range.bodyEnd) {
        result += body.slice(markup + 9, range.bodyEnd);
        plainStart = range.bodyEnd;
        break;
      }
      result += body.slice(markup + 9, markupEnd);
      cursor = markupEnd + 3;
    } else if (body.startsWith('<!--', markup)) {
      const markupEnd = body.indexOf('-->', markup + 4);
      cursor = markupEnd === -1 || markupEnd > range.bodyEnd
        ? range.bodyEnd
        : markupEnd + 3;
    } else {
      const tagEnd = findTagEnd(body, markup + 1);
      cursor = tagEnd === -1 || tagEnd >= range.bodyEnd ? range.bodyEnd : tagEnd + 1;
    }
    plainStart = cursor;
  }
  if (plainStart < range.bodyEnd) {
    result += decodeEntities(body.slice(plainStart, range.bodyEnd));
  }
  return result.trim();
}

function readElementAttribute(
  body: string,
  target: string,
  attribute: string,
  range?: ElementRange,
): string | undefined {
  const child = findChildElement(body, target, 0, range);
  if (!child) return undefined;
  return readAttribute(body, attribute, child.tagStart + 1, child.tagEnd + 1);
}

function findChildElement(body: string, target: string, from = 0, range?: ElementRange): ElementRange | null {
  const needle = `<${target}`;
  let cursor = from;
  while (true) {
    const tagStart = body.indexOf(needle, cursor);
    if (tagStart === -1) return null;
    const afterName = tagStart + needle.length;
    const code = body.charCodeAt(afterName);
    if (code !== 62 && code !== 47 && !isSpace(code)) {
      cursor = afterName;
      continue;
    }
    const tagEnd = findTagEnd(body, afterName);
    if (tagEnd === -1) return null;
    return readElementRange(body, target, tagStart, tagEnd, range ?? emptyRange());
  }
}

function decodeEntities(value: string): string {
  if (value.indexOf('&') === -1) return value;
  return value.replace(/&(#(?:x[0-9a-fA-F]+|\d+)|amp|lt|gt|quot|apos);/gi, (whole, entity: string) => {
    if (entity.charCodeAt(0) === 35) {
      const hex = entity.charCodeAt(1) === 120 || entity.charCodeAt(1) === 88;
      const code = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    switch (entity.toLowerCase()) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: return whole;
    }
  });
}

// A kept programme: given to the sink at `position`, or waiting as its
// `raw` text (position -1) until finish builds it.
interface KeptProgramme {
  id: string;
  position: number;
  seq: number;
  start: number;
  stop: number;
  raw: string | RawProgrammeText | null;
  catchupId: string;
}

// A body this short is mostly the text a programme is built from, and one
// copy of it costs less than finding each part.
const WHOLE_BODY_CHARS = 384;

// The undecoded text of the elements a programme is built from, in one flat
// string: title, desc, and category contents, then the icon start tag. The
// rest of a long body (credits, ratings, other languages) is not kept.
interface RawProgrammeText {
  text: string;
  titleEnd: number;
  descEnd: number;
  categoryEnd: number;
}

function elementContent(body: string, target: string): string {
  const range = findChildElement(body, target);
  return range ? body.slice(range.bodyStart, range.bodyEnd) : '';
}

function detachedText(value: string): string {
  return [value, ''].join(' ').slice(0, value.length);
}

function rawProgrammeText(body: string): string | RawProgrammeText {
  if (body.length <= WHOLE_BODY_CHARS) return detachedText(body);
  const title = elementContent(body, 'title');
  const desc = elementContent(body, 'desc');
  const category = elementContent(body, 'category');
  const icon = findChildElement(body, 'icon');
  // Joining copies, so the text no longer pins the XML buffer.
  const text = [title, desc, category, icon ? body.slice(icon.tagStart, icon.tagEnd + 1) : ''].join('');
  const titleEnd = title.length;
  const descEnd = titleEnd + desc.length;
  return { text, titleEnd, descEnd, categoryEnd: descEnd + category.length };
}

// Reads each part as readElementText and readElementAttribute read it in the
// whole body: neither looks past an element's own range.
function buildProgrammeFromRaw(
  start: number,
  stop: number,
  raw: RawProgrammeText,
  catchupIdText: string,
): Programme {
  const { text, titleEnd, descEnd, categoryEnd } = raw;
  const content = (from: number, to: number): string => (from === to
    ? ''
    : readRangeText(text, { tagStart: from, tagEnd: from, bodyStart: from, bodyEnd: to, elementEnd: to }));
  const texts = [
    content(0, titleEnd),
    content(titleEnd, descEnd),
    content(descEnd, categoryEnd),
    categoryEnd < text.length ? readAttribute(text, 'src', categoryEnd + 1, text.length) ?? '' : '',
  ];
  return programmeFrom(start, stop, texts, catchupIdText);
}

function buildProgramme(start: number, stop: number, body: string, catchupIdText: string): Programme {
  return programmeFrom(start, stop, [
    readElementText(body, 'title'),
    readElementText(body, 'desc'),
    readElementText(body, 'category'),
    readElementAttribute(body, 'icon', 'src') ?? '',
  ], catchupIdText);
}

function programmeFrom(start: number, stop: number, texts: string[], catchupIdText: string): Programme {
  // Copied with the texts, so it no longer pins the XML buffer.
  if (catchupIdText) texts.push(catchupIdText);
  const [title, description, category, icon, catchupId] = copyStrings(texts);
  const programme: Programme = {
    start: new Date(start),
    stop: new Date(stop),
    title,
    description,
    category,
    icon,
  };
  if (catchupId) programme.catchupId = catchupId;
  return programme;
}

function copyString(value: string): string {
  if (value.length < 13) return value;
  return textDecoder.decode(textEncoder.encode(value));
}

function copyStrings(values: readonly string[]): string[] {
  // Retained slices share this compact parent instead of pinning the XML buffer.
  const joined = values.join('\0');
  const copies = new Array<string>(values.length);
  let offset = 0;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    copies[i] = value.length < 13 ? value : joined.slice(offset, offset + value.length);
    offset += value.length + 1;
  }
  return copies;
}

function parseTimestamp(value: string | undefined): ParsedTimestamp | null {
  if (!value) return null;
  let start = 0;
  let end = value.length;
  while (start < end && isSpace(value.charCodeAt(start))) start++;
  while (end > start && isSpace(value.charCodeAt(end - 1))) end--;
  if (end - start < 14) return null;

  const year = readDigits(value, start, 4);
  const month = readDigits(value, start + 4, 2);
  const day = readDigits(value, start + 6, 2);
  const hour = readDigits(value, start + 8, 2);
  const minute = readDigits(value, start + 10, 2);
  const second = readDigits(value, start + 12, 2);
  if (year < 0 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)
      || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return null;
  }

  let cursor = start + 14;
  while (cursor < end && isSpace(value.charCodeAt(cursor))) cursor++;
  let offsetMinutes: number | null = null;
  if (cursor < end) {
    const sign = value.charCodeAt(cursor);
    if ((sign !== 43 && sign !== 45) || cursor + 5 !== end) return null;
    const offsetHours = readDigits(value, cursor + 1, 2);
    const offsetMins = readDigits(value, cursor + 3, 2);
    if (offsetHours < 0 || offsetHours > 23 || offsetMins < 0 || offsetMins > 59) return null;
    offsetMinutes = (offsetHours * 60 + offsetMins) * (sign === 45 ? -1 : 1);
  }

  const localUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  return {
    time: localUtc - (offsetMinutes ?? 0) * 60000,
    offsetMinutes,
  };
}

function readDigits(value: string, start: number, length: number): number {
  let result = 0;
  for (let i = 0; i < length; i++) {
    const digit = value.charCodeAt(start + i) - 48;
    if (digit < 0 || digit > 9) return -1;
    result = result * 10 + digit;
  }
  return result;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function isSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isNameChar(code: number): boolean {
  return (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
    || code === 45 || code === 95 || code === 58 || code === 46;
}
