// Shared with the app worker, so it must stay free of DOM and storage access.
//
// The cached playlist is a head record plus chunk records of a few thousand
// channels each. Reading one value deserializes all of it in a single task,
// so the chunks let a launch show the first channels while the rest load.

import type { Channel } from '../types';
import { compactShape, isChannel, LiveChannel, plainChannel } from './live-channel-block';
import { serializedBytes } from '../utils/serialized-bytes';

// The first chunk is small so a launch shows channels soon; the rest are
// larger, since every chunk read costs its own transaction and task.
export const PLAYLIST_FIRST_CHUNK_SIZE = 2000;
export const PLAYLIST_CHUNK_SIZE = 8000;

function storedRow(value: unknown): unknown {
  return value instanceof LiveChannel ? plainChannel(value) : value;
}

// The first block stays ready to render. Later blocks share a playlist ID
// and store five strings followed by null, a stream ID, or archive days
// followed by the stream ID, archive URL and optional clock.
function channelBlock(channels: unknown[], start: number, end: number) {
  const first = channels[start];
  const source = isChannel(first) ? first.playlistIds[0] : undefined;
  if (!start || end - start < PLAYLIST_FIRST_CHUNK_SIZE || typeof source !== 'string') {
    return channels.slice(start, end).map(storedRow);
  }
  const flat: unknown[] = [];
  let live: boolean | undefined;
  for (let i = start; i < end; i++) {
    const channel = channels[i];
    const packed = channel instanceof LiveChannel && channel.playlistIds.length === 1
      && channel.playlistIds[0] === source && channel.sourceName === undefined
      && channel.sourceGroup === undefined && channel.groupKey === undefined
      && channel.catchupTimeOffsetMinutes === undefined;
    if (!packed && !compactShape(channel, source)) {
      flat.push(storedRow(channel));
      continue;
    }
    if (channel.catchupStreamId) {
      live ??= channel.liveStreamId !== undefined;
      if (live !== (channel.liveStreamId !== undefined)) {
        flat.push(storedRow(channel));
        continue;
      }
    }
    flat.push(channel.id, channel.name, channel.logo, channel.group, channel.url);
    if (channel.catchup) {
      flat.push(channel.catchupDays, channel.catchupStreamId, channel.catchupSource, channel.catchupTimeZone ?? null);
    } else flat.push(channel.catchupStreamId ?? null);
  }
  return flat.length === end - start ? flat : { source, flat, count: end - start, ...(live ? { live } : {}) };
}

export function playlistChannelsBytes(channels: unknown[], blocks?: unknown[]): number {
  let bytes = 0;
  for (let start = 0; start < channels.length;) {
    const end = Math.min(channels.length, start + (start ? PLAYLIST_CHUNK_SIZE : PLAYLIST_FIRST_CHUNK_SIZE));
    const block = channelBlock(channels, start, end);
    blocks?.push(block);
    bytes += serializedBytes(block);
    start = end;
  }
  return channels.length ? bytes : serializedBytes([]);
}

function unpackChannelBlock(value: Record<string, unknown>): Channel[] | null {
  const { source, flat, count } = value;
  if (typeof source !== 'string' || !Array.isArray(flat) || typeof count !== 'number'
    || !Number.isSafeInteger(count) || count <= 0 || count > PLAYLIST_CHUNK_SIZE) return null;
  const fields: unknown[] = flat;
  const rows = new Array<Channel>(count);
  const playlistIds = [source];
  let at = 0;
  for (let i = 0; i < count; i++) {
    const id = fields[at++];
    if (isChannel(id)) {
      rows[i] = id;
      continue;
    }
    const name = fields[at++], logo = fields[at++], group = fields[at++], url = fields[at++];
    const tail = fields[at++];
    if (typeof id !== 'string' || typeof name !== 'string' || typeof logo !== 'string'
      || typeof group !== 'string' || typeof url !== 'string') return null;
    const channel: Channel = {
      id, name, logo, group, url, extras: null, playlistIds, catchup: '', catchupSource: '', catchupDays: 0,
    };
    if (typeof tail === 'number') {
      const stream = fields[at++], archive = fields[at++], zone = fields[at++];
      if (typeof stream !== 'string' || typeof archive !== 'string' || (zone !== null && typeof zone !== 'string')) return null;
      channel.catchup = 'xtream';
      channel.catchupSource = archive;
      channel.catchupDays = tail;
      channel.catchupStreamId = stream;
      channel.catchupAccountId = source;
      if (zone !== null) channel.catchupTimeZone = zone;
    } else if (typeof tail === 'string') channel.catchupStreamId = tail;
    else if (tail !== null) return null;
    if (value.live && channel.catchupStreamId) channel.liveStreamId = channel.catchupStreamId;
    rows[i] = channel;
  }
  return at === flat.length ? rows : null;
}

export interface PlaylistChunkInfo {
  chunkCount: number;
  channelCount: number;
}

// Zero-padded so the chunks sort in order within the key range.
export function playlistChunkKey(key: string, index: number): string {
  return `${key}#${String(1000000 + index).slice(1)}`;
}

export function playlistChunkRange(key: string): [string, string] {
  return [`${key}#`, `${key}#\uffff`];
}

export function isPlaylistChunkKey(key: unknown): boolean {
  return typeof key === 'string' && key.indexOf('#') >= 0;
}

export function playlistChunkInfo(data: unknown): PlaylistChunkInfo | null {
  if (!data || typeof data !== 'object') return null;
  const { chunkCount, channelCount } = data as Partial<PlaylistChunkInfo>;
  return typeof chunkCount === 'number' && typeof channelCount === 'number'
    ? { chunkCount, channelCount }
    : null;
}

/**
 * Splits a record whose `data.channels` holds the list into a head that
 * counts the chunks instead and the chunk records, which carry the head's
 * key path and timestamp so a reader can tell they belong together.
 */
export function splitPlaylistRecord(
  record: Record<string, unknown>,
  keyPath: string,
  blocks?: unknown[],
): { head: Record<string, unknown>; chunks: Array<Record<string, unknown>> } {
  const data = record.data as Record<string, unknown>;
  const channels = data.channels as unknown[];
  const key = String(record[keyPath]);
  const chunks: Array<Record<string, unknown>> = [];
  for (let start = 0; start < channels.length;) {
    const end = Math.min(channels.length, start + (chunks.length ? PLAYLIST_CHUNK_SIZE : PLAYLIST_FIRST_CHUNK_SIZE));
    chunks.push({
      [keyPath]: playlistChunkKey(key, chunks.length),
      timestamp: record.timestamp,
      channels: blocks?.[chunks.length] ?? channelBlock(channels, start, end),
    });
    start = end;
  }
  const headData: Record<string, unknown> = {};
  for (const field in data) if (field !== 'channels') headData[field] = data[field];
  headData.chunkCount = chunks.length;
  headData.channelCount = channels.length;
  return { head: { ...record, data: headData }, chunks };
}

/** A chunk's channels, or null when it is missing or from another write. */
export function playlistChunkChannels(chunk: unknown, timestamp: unknown): Channel[] | null {
  if (!chunk || typeof chunk !== 'object') return null;
  const { channels, timestamp: chunkTimestamp } = chunk as Record<string, unknown>;
  if (chunkTimestamp !== timestamp) return null;
  if (Array.isArray(channels)) return channels.every(isChannel) ? channels : null;
  return channels && typeof channels === 'object' ? unpackChannelBlock(channels as Record<string, unknown>) : null;
}

/** The head with its chunks' channels joined back into `data.channels`. */
export function joinPlaylistRecord(
  head: Record<string, unknown>,
  chunks: readonly unknown[],
): Record<string, unknown> | null {
  const info = playlistChunkInfo(head.data);
  if (!info || chunks.length !== info.chunkCount) return null;
  const channels: unknown[] = [];
  for (const chunk of chunks) {
    const part = playlistChunkChannels(chunk, head.timestamp);
    if (!part) return null;
    for (const channel of part) channels.push(channel);
  }
  if (channels.length !== info.channelCount) return null;
  return { ...head, data: { ...(head.data as Record<string, unknown>), channels } };
}

export interface PlaylistChunkWrite {
  store: string;
  value?: Record<string, unknown>;
  deleteRange?: [string, string];
}

/** The writes that replace a cached playlist and every chunk of the last one. */
export function chunkedPlaylistWrites(
  store: string,
  record: Record<string, unknown>,
  keyPath: string,
  blocks?: unknown[],
): PlaylistChunkWrite[] {
  const { head, chunks } = splitPlaylistRecord(record, keyPath, blocks);
  return [
    { store, deleteRange: playlistChunkRange(String(record[keyPath])) },
    { store, value: head },
    ...chunks.map(value => ({ store, value })),
  ];
}
