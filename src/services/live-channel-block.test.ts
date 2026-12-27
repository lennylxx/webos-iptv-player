import { expect, it } from 'vitest';
import type { Channel } from '../types';
import { channelRows, LiveChannel, packChannels, plainChannel } from './live-channel-block';
import { joinPlaylistRecord, playlistChannelsBytes, splitPlaylistRecord } from './playlist-chunks';
import { cachedChannelMatches } from './cache-equality';

function channel(i: number): Channel {
  return {
    id: String(i), name: `Ch ${i}`, logo: '', group: 'Group 1', url: `http://host/${i}`,
    extras: null, playlistIds: ['p1'], catchup: '', catchupSource: '', catchupDays: 0,
  };
}

it('preserves text boundaries, optional stream IDs and exceptional rows through transfer', () => {
  const rows = Array.from({ length: 512 }, (_, i) => channel(i));
  rows[0].id = '\uFEFF001';
  rows[1].name = '甲\0乙';
  rows[2].name = '𝄞';
  rows[3].httpHeaders = { h1: 'v1' };
  rows[4].playlistIds = ['p1', 'p2'];
  rows[5].catchupStreamId = '';
  rows[6].sourceGroups = ['g1', 'g2'];
  rows[7].url = 'http://host/' + 'x'.repeat(65536);
  rows[511] = { ...rows[511], catchup: 'xtream', catchupDays: 0, catchupSource: 'http://host/archive',
    catchupStreamId: '002', catchupAccountId: 'p1', catchupTimeZone: 'z1' };
  const block = packChannels(rows, 'p1')!;
  const transfer = [block.ends.buffer, block.days.buffer];
  const received = structuredClone(block, { transfer });
  expect(transfer.every(buffer => !buffer.byteLength)).toBe(true);
  const list = channelRows(received, ['p1']);
  expect(list[511]).toBeInstanceOf(LiveChannel);
  expect(list.map(plainChannel)).toStrictEqual(rows);
  expect(JSON.stringify(list)).toBe(JSON.stringify(rows));
  expect(playlistChannelsBytes(list)).toBe(playlistChannelsBytes(rows));
  const record = (channels: Channel[]) => splitPlaylistRecord({ key: 'k', data: { channels } }, 'key');
  expect(structuredClone(record(list))).toStrictEqual(record(rows));
});

it('keeps late clock data and customized source fields when a page writes the cache', () => {
  const rows = [channel(0), channel(1)];
  rows[0] = { ...rows[0], catchup: 'xtream', catchupDays: 7, catchupSource: 'http://host/a',
    catchupStreamId: '001', catchupAccountId: 'p1' };
  const [first, second] = channelRows(packChannels(rows, 'p1')!, ['p1']);
  first.catchupTimeZone = 'z1';
  first.catchupTimeOffsetMinutes = 0;
  first.sourceName = first.name;
  first.name = 'Bravo';
  first.sourceGroup = first.group;
  first.group = 'Group 2';
  first.groupKey = 'g2';
  const stored = plainChannel(first);
  expect(stored).toEqual({ ...rows[0], catchupTimeZone: 'z1', catchupTimeOffsetMinutes: 0,
    sourceName: 'Ch 0', name: 'Bravo', sourceGroup: 'Group 1', group: 'Group 2', groupKey: 'g2' });
  expect(cachedChannelMatches({ ...rows[0], catchupTimeZone: 'z1', catchupTimeOffsetMinutes: 0 }, stored)).toBe(true);
  expect(plainChannel(second)).toStrictEqual(rows[1]);
});

it('shares the compact ID column without treating an archive ID as a live identity', () => {
  const rows = Array.from({ length: 512 }, (_, i) => ({
    ...channel(i), catchupStreamId: String(i), liveStreamId: String(i),
  }));
  rows[1].catchupStreamId = '999';
  const list = channelRows(packChannels(rows, 'p1')!, ['p1']);
  expect(list[0]).toBeInstanceOf(LiveChannel);
  expect(list.map(plainChannel)).toStrictEqual(rows);
  const channels = Array.from({ length: 4096 }, (_, i) => list[i % list.length]);
  const { head, chunks } = splitPlaylistRecord({ key: 'k', timestamp: 1, data: { channels } }, 'key');
  const restored = joinPlaylistRecord(head, chunks)?.data as { channels: Channel[] };
  expect(restored.channels.slice(-rows.length)).toStrictEqual(rows);
});

it('keeps the original batch when most rows need their original shape', () => {
  const rows = [channel(0), channel(1), channel(2)];
  rows[0].catchupInherited = true;
  rows[1].sourceAttributes = { k: 'v' };
  expect(packChannels(rows, 'p1')).toBeNull();
});
