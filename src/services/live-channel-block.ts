import type { Channel } from '../types';

const CHANNEL_FIELDS = [
  'id', 'name', 'logo', 'group', 'url', 'extras', 'playlistIds', 'catchup', 'catchupSource', 'catchupDays',
  'catchupStreamId', 'catchupAccountId', 'catchupTimeZone',
];

export function isChannel(row: unknown): row is Channel {
  if (!row || typeof row !== 'object') return false;
  const channel = row as Partial<Channel>;
  return typeof channel.id === 'string' && typeof channel.name === 'string' && typeof channel.logo === 'string'
    && typeof channel.group === 'string' && typeof channel.url === 'string' && Array.isArray(channel.playlistIds)
    && typeof channel.catchup === 'string' && typeof channel.catchupSource === 'string'
    && typeof channel.catchupDays === 'number';
}

// The refresh comparison includes key order. Leave other shapes intact,
// including channels with provider attributes, headers or multiple sources.
export function compactShape(channel: unknown, source: string): channel is Channel {
  if (!isChannel(channel) || channel.extras !== null
    || channel.playlistIds.length !== 1 || channel.playlistIds[0] !== source) return false;
  let count = 0;
  for (const field in channel) {
    // The compact stream column can represent both IDs only when they agree.
    if (field === 'liveStreamId') {
      if (channel.liveStreamId !== channel.catchupStreamId) return false;
      continue;
    }
    if (field !== CHANNEL_FIELDS[count++]) return false;
  }
  if (count === 10 || count === 11) {
    return channel.catchup === '' && channel.catchupSource === '' && channel.catchupDays === 0
      && (count === 10 || typeof channel.catchupStreamId === 'string');
  }
  return (count === 12 || count === 13) && channel.catchup === 'xtream'
    && channel.catchupAccountId === source && typeof channel.catchupStreamId === 'string'
    && (count === 12 || typeof channel.catchupTimeZone === 'string');
}

// Keep the first batch ready for immediate display. Bound the text a single
// playing channel can retain after a playlist is replaced.
export const LIVE_BLOCK_SIZE = 512;
const fields = ['id', 'name', 'logo', 'group', 'url', 'catchupStreamId', 'catchupSource'] as const;
const enum Field { Id, Name, Logo, Group, Url, Stream, Archive }

export interface LiveChannelBlock {
  live?: boolean;
  text: string[];
  ends: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;
  days: Uint8Array<ArrayBuffer>;
  zones: (string | undefined)[];
  exceptions: Map<number, Channel>;
}

// Separate strings per column keep a wide name from widening all the URLs.
export function packChannels(rows: Channel[], source: string): LiveChannelBlock | null {
  const exceptions = new Map<number, Channel>();
  const live = rows.some(ch => ch.liveStreamId !== undefined);
  for (let i = 0; i < rows.length; i++) {
    const ch = rows[i];
    if (!compactShape(ch, source) || ch.catchupStreamId === '' || (live && ch.liveStreamId !== ch.catchupStreamId)
        || !Number.isInteger(ch.catchupDays) || ch.catchupDays < 0 || ch.catchupDays >= 255) exceptions.set(i, ch);
  }
  if (!rows.length || exceptions.size * 2 >= rows.length) return null;
  const days = new Uint8Array(rows.length);
  const zones: (string | undefined)[] = [];
  let ends: LiveChannelBlock['ends'] = new Uint16Array(rows.length * fields.length);
  const parts = new Array<string>(rows.length);
  const text = fields.map((field, column) => {
    let end = 0;
    for (let i = 0; i < rows.length; i++) {
      const value = exceptions.has(i) ? '' : rows[i][field] ?? '';
      parts[i] = value;
      end += value.length;
      if (end > 0xffff && ends instanceof Uint16Array) ends = new Uint32Array(ends);
      ends[column * rows.length + i] = end;
    }
    return parts.join('');
  });
  for (let i = 0; i < rows.length; i++) {
    const ch = rows[i];
    if (exceptions.has(i)) continue;
    days[i] = ch.catchup ? ch.catchupDays + 1 : 0;
    if (ch.catchupTimeZone !== undefined) zones[i] = ch.catchupTimeZone;
  }
  return { text, ends, days, zones, exceptions, live };
}

// Row identity stays stable across groups and edits. Only changed names and
// groups need an own property; reads otherwise go straight to the block.
export class LiveChannel implements Channel {
  declare sourceVariants?: Channel['sourceVariants'];
  declare xtreamDirect?: boolean;
  declare directExactOnly?: boolean;
  declare liveAccountId?: string;
  declare sourceName?: string;
  declare sourceGroup?: string;
  declare groupKey?: string;
  declare catchupTimeOffsetMinutes?: number;
  visibleIndex = -1;
  constructor(private readonly block: LiveChannelBlock, private readonly row: number,
    public playlistIds: readonly string[]) {}

  private value(field: Field): string {
    const offset = field * this.block.days.length + this.row;
    return this.block.text[field].slice(this.row ? this.block.ends[offset - 1] : 0, this.block.ends[offset]);
  }

  get id(): string { return this.value(Field.Id); }
  get name(): string { return this.value(Field.Name); }
  set name(value: string) { this.override('name', value); }
  get group(): string { return this.value(Field.Group); }
  set group(value: string) { this.override('group', value); }
  get logo(): string { return this.value(Field.Logo); }
  get url(): string { return this.value(Field.Url); }
  get extras(): null { return null; }
  get catchup(): string { return this.block.days[this.row] ? 'xtream' : ''; }
  get catchupDays(): number { return this.block.days[this.row] ? this.block.days[this.row] - 1 : 0; }
  get catchupSource(): string { return this.value(Field.Archive); }
  get catchupStreamId(): string | undefined { return this.value(Field.Stream) || undefined; }
  get liveStreamId(): string | undefined { return this.block.live ? this.catchupStreamId : undefined; }
  get catchupAccountId(): string | undefined { return this.catchup ? this.playlistIds[0] : undefined; }
  get catchupTimeZone(): string | undefined { return this.block.zones[this.row]; }
  set catchupTimeZone(value: string | undefined) { this.override('catchupTimeZone', value); }

  private override(key: 'name' | 'group' | 'catchupTimeZone', value: string | undefined): void {
    if (this[key] !== value) Object.defineProperty(this, key, { value, writable: true, configurable: true, enumerable: true });
  }

  toJSON(): Channel { return plainChannel(this); }
}

export function channelRows(block: LiveChannelBlock, ids: readonly string[]): Channel[] {
  const rows = new Array<Channel>(block.days.length);
  for (let i = 0; i < rows.length; i++) {
    rows[i] = block.exceptions.get(i) ?? new LiveChannel(block, i, ids);
  }
  block.exceptions.clear();
  return rows;
}

export function plainChannel(ch: Channel): Channel {
  if (!(ch instanceof LiveChannel)) return ch;
  const row: Channel = {
    id: ch.id, name: ch.name, logo: ch.logo, group: ch.group, url: ch.url, extras: null,
    playlistIds: ch.playlistIds, catchup: ch.catchup, catchupSource: ch.catchupSource, catchupDays: ch.catchupDays,
  };
  if (ch.catchupStreamId !== undefined) row.catchupStreamId = ch.catchupStreamId;
  if (ch.catchupAccountId !== undefined) row.catchupAccountId = ch.catchupAccountId;
  if (ch.catchupTimeZone !== undefined) row.catchupTimeZone = ch.catchupTimeZone;
  if (ch.catchupTimeOffsetMinutes !== undefined) row.catchupTimeOffsetMinutes = ch.catchupTimeOffsetMinutes;
  if (ch.liveStreamId !== undefined) row.liveStreamId = ch.liveStreamId;
  if (ch.liveAccountId) row.liveAccountId = ch.liveAccountId;
  if (ch.xtreamDirect) row.xtreamDirect = true;
  if (ch.directExactOnly) row.directExactOnly = true;
  if (ch.sourceVariants) row.sourceVariants = ch.sourceVariants;
  if (ch.sourceName !== undefined) row.sourceName = ch.sourceName;
  if (ch.sourceGroup !== undefined) row.sourceGroup = ch.sourceGroup;
  if (ch.groupKey !== undefined) row.groupKey = ch.groupKey;
  return row;
}
