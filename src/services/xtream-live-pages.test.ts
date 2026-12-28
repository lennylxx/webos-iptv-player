import { expect, it, onTestFinished, vi } from 'vitest';
import { channelRows, LIVE_BLOCK_SIZE } from './live-channel-block';
import { heldLiveStreams, holdLiveStreams, livePage } from '../workers/held-values';
import { loadLiveStreamsCatalog, type XtreamLiveStream } from './xtream-client';

it('keeps shared direct addresses exact when a category filter hides the other owner', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([
    { stream_id: 101, category_id: 'a', direct_source: 'http://host/play?token=a' },
    { stream_id: 102, category_id: 'b', direct_source: 'http://host/play?token=b' },
  ]))));
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const result = await loadLiveStreamsCatalog({
    url: 'http://host/live', timeout: 1000, maxBytes: 5000, forPlaylist: { filter: { mode: 'include', ids: ['b'] } },
  });
  const page = livePage(result.held!.token, {
    accountId: 'x', credentials: { baseUrl: 'http://host', username: 'u', password: 'p' },
    output: 'ts', categories: [], clock: null,
  });
  expect(page?.channels).toMatchObject([{
    liveStreamId: '102', url: 'http://host/play?token=b', xtreamDirect: true, directExactOnly: true,
  }]);
});

it('pulls 57688 ordered API rows a block at a time and expires the token at EOF', () => {
  const rows = Array.from({ length: 57688 }, (_, i): XtreamLiveStream => ({
    streamId: String(i), name: 'Channel ' + i, epgChannelId: 'c' + i, icon: '', categoryId: '1',
    categoryIds: i === 511 ? ['2'] : [], directSource: i === 512 ? 'http://host/file' : '',
    archive: i % 2 === 1, archiveDurationDays: 3,
  }));
  const token = holdLiveStreams(rows);
  const options = {
    accountId: 'a', output: 'ts' as const,
    credentials: { baseUrl: 'http://host', username: 'u', password: 'p' },
    categories: [{ id: '1', name: 'A', parentId: '' }, { id: '2', name: 'B', parentId: '', isAdult: true }],
    clock: { timeZone: 'Zone', offsetMinutes: 120 },
  };
  let seen = 0;
  for (;;) {
    const page = livePage(token, seen ? undefined : options)!;
    if (!seen) {
      // Only the worker cursor owns the input after the first page.
      expect(heldLiveStreams(token)).toBeNull();
      expect(rows[0]).toBeUndefined();
      expect(rows[LIVE_BLOCK_SIZE]).toBeDefined();
    }
    expect(page.block).toBeDefined();
    const channels = channelRows(page.block!, ['a']);
    expect(channels.length).toBeLessThanOrEqual(LIVE_BLOCK_SIZE);
    for (const ch of channels) {
      if (ch.id !== 'c' + String(seen)) throw new Error('Out of order');
      if (seen === 511) expect(ch.sourceAttributes?.adult).toBe('1');
      if (seen === 512) expect(ch).toMatchObject({ url: 'http://host/file', xtreamDirect: true, liveStreamId: '512' });
      if (seen === 57687) expect(ch).toMatchObject({
        liveStreamId: '57687', catchupDays: 3, catchup: 'xtream', catchupAccountId: 'a', catchupTimeZone: 'Zone', group: 'A',
      });
      seen++;
    }
    if (page.done) break;
  }
  expect(seen).toBe(57688);
  expect(livePage(token)).toBeNull();
});
