import { UNCATEGORIZED_GROUP, type Channel } from '../types';
import { xtreamLiveUrl, xtreamCatchupSource, type XtreamCredentials, type XtreamLiveOutput } from '../utils/xtream-url';
import type { XtreamLiveCategory, XtreamLiveStream, XtreamServerClock } from './xtream-client';
import { LIVE_BLOCK_SIZE, packChannels, type LiveChannelBlock } from './live-channel-block';

export interface LivePageOptions {
  accountId: string;
  credentials: XtreamCredentials;
  output: XtreamLiveOutput;
  categories: XtreamLiveCategory[];
  clock: XtreamServerClock | null;
}

export interface LivePage {
  block?: LiveChannelBlock;
  channels?: Channel[];
  done: boolean;
  archived: number;
  enabled: number;
}

function usableDirectSource(value: string): string {
  if (!value) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? value : '';
  } catch {
    return '';
  }
}

// Consume the filtered stream list in order. The next pull acknowledges
// the previous block, so a slow page never queues an entire catalog.
export class LivePages {
  private index = 0;
  private enabled = 0;
  private readonly names = new Map<string, string>();
  private readonly adult = new Set<string>();
  private readonly archives = new Map<string, number>();

  private readonly streams: (XtreamLiveStream | undefined)[];

  constructor(streams: XtreamLiveStream[], private readonly options: LivePageOptions, private readonly consume = false) {
    this.streams = streams;
    for (const category of options.categories) {
      this.names.set(category.id, category.name);
      if (category.isAdult) this.adult.add(category.id);
    }
    for (const stream of streams) {
      if (stream.archive) this.archives.set(stream.streamId, stream.archiveDurationDays);
    }
  }

  next(): LivePage {
    const { accountId, credentials, output, clock } = this.options;
    const end = Math.min(this.streams.length, this.index + LIVE_BLOCK_SIZE);
    const channels: Channel[] = [];
    const playlistIds = [accountId];
    for (; this.index < end; this.index++) {
      const stream = this.streams[this.index]!;
      // The worker owns this list exclusively. The page may instead share a client's rows.
      if (this.consume) this.streams[this.index] = undefined;
      const id = stream.streamId;
      const direct = usableDirectSource(stream.directSource);
      const channel: Channel = {
        id: stream.epgChannelId || id,
        name: stream.name || id,
        logo: stream.icon,
        group: this.names.get(stream.categoryId) || UNCATEGORIZED_GROUP,
        url: direct || xtreamLiveUrl(credentials, id, output),
        extras: null, playlistIds, catchup: '', catchupSource: '', catchupDays: 0, catchupStreamId: id,
        liveStreamId: id,
        ...(direct ? { xtreamDirect: true } : {}),
        ...(direct && stream.directExactOnly ? { directExactOnly: true } : {}),
      };
      if (stream.isAdult || this.adult.has(stream.categoryId) || stream.categoryIds?.some(key => this.adult.has(key))) {
        channel.sourceAttributes = { adult: '1' };
      }
      const days = this.archives.get(id);
      if (days !== undefined) {
        channel.catchup = 'xtream';
        channel.catchupSource = xtreamCatchupSource(credentials, id, output);
        channel.catchupDays = days;
        channel.catchupAccountId = accountId;
        if (clock?.timeZone) channel.catchupTimeZone = clock.timeZone;
        this.enabled++;
      }
      channels.push(channel);
    }
    const block = this.streams.length >= LIVE_BLOCK_SIZE ? packChannels(channels, accountId) : null;
    return {
      ...(block ? { block } : { channels }),
      done: this.index === this.streams.length, archived: this.archives.size, enabled: this.enabled,
    };
  }
}
