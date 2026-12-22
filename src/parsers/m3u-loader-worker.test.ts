import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { M3UWorkerChunk, M3UWorkerRequest, M3UWorkerResponse } from '../workers/tasks';
import type { Channel } from '../types';

// The page side of the M3U load, with the worker's messages cloned as
// postMessage would: the page's channels are copies of the worker's.
const { workerTask } = vi.hoisted(() => ({
  workerTask: vi.fn<(
    task: string,
    request: unknown,
    onChunk: (chunk: unknown) => void,
  ) => Promise<unknown>>(),
}));

vi.mock('../workers/app-worker-client', () => ({
  runAppWorkerTask: workerTask,
  retainAppWorker: () => () => undefined,
  appWorkerGeneration: () => 0,
}));

import { fetchAndParseM3U, fetchAndParseM3UInWorker } from './m3u-loader';
import { LiveChannel, plainChannel } from '../services/live-channel-block';
import { releaseHeldRecord } from '../services/held-records';
import { measureHeldValue, releaseHeldValue, writeHeldValue } from '../workers/held-values';
import { SearchCacheError, type CacheWrite } from '../workers/search-cache-reader';
import { parseSourceIndex, sourceIndexValue } from '../workers/search-source-index';
import { joinPlaylistRecord, playlistChannelsBytes } from '../services/playlist-chunks';
import { PLAYLIST_STORE, SEARCH_INDEX_STORE } from '../services/idb-schema';

function streamResponse(text: string): Response {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }));
}

beforeEach(() => {
  vi.stubGlobal('Worker', class {});
  workerTask.mockImplementation(async (_task, request, onChunk) => {
    const result = await fetchAndParseM3UInWorker(
      request as M3UWorkerRequest,
      (chunk, transfer) => onChunk(structuredClone(chunk, { transfer })),
    );
    return structuredClone(result);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function headerPlaylist(inherited: number, tail: string[]): string {
  const lines = ['#EXTM3U catchup="shift" catchup-days="7"'];
  for (let i = 0; i < inherited; i++) lines.push(`#EXTINF:-1,Ch ${String(i)}`, `http://host/c${String(i)}.ts`);
  return lines.concat(tail).join('\n');
}

it('streams a plain first batch then stable compact rows with the same IDs and header exceptions', async () => {
  const lines = ['#EXTM3U'];
  for (let i = 0; i < 1030; i++) {
    lines.push(`#EXTINF:-1 tvg-id="ch${i}" group-title="Group 1",Ch ${i}`);
    if (i === 513) lines.push('#EXTVLCOPT:http-user-agent=Agent');
    lines.push(`http://host/${i}`);
  }
  vi.stubGlobal('fetch', vi.fn(async () => streamResponse(lines.join('\n'))));
  const batches: Channel[][] = [];
  const result = await fetchAndParseM3U('http://host/a', 5000, undefined, '', undefined, undefined,
    'p1', true, undefined, rows => batches.push(rows));
  const rows = result.data.channels;
  try {
    expect(rows).toHaveLength(1030);
    expect(rows[0]).not.toBeInstanceOf(LiveChannel);
    expect(rows[512]).toBeInstanceOf(LiveChannel);
    expect(rows[512]).toBe(batches[1][0]);
    expect(rows[513].httpHeaders).toEqual({ 'User-Agent': 'Agent' });
    expect(rows[513].playlistIds).toBe(rows[0].playlistIds);
    expect(rows[1024].playlistIds).toBe(rows[0].playlistIds);
    const plain = await fetchAndParseM3U('http://host/a', 5000, undefined, '', undefined, undefined, 'p1');
    expect(rows.map(plainChannel)).toStrictEqual(plain.data.channels);
  } finally {
    workerTask.mockResolvedValueOnce(undefined);
    releaseHeldRecord(rows);
    releaseHeldValue(result.held!.token);
  }
});

it('retries a held playlist after column transfer and writes a searchable cache', async () => {
  const lines = ['#EXTM3U'];
  for (let i = 0; i < 4100; i++) {
    lines.push(`#EXTINF:-1,Ch ${i}`);
    if (i === 4097) lines.push('#EXTVLCOPT:http-user-agent=Agent');
    lines.push(`http://host/${i}`);
  }
  vi.stubGlobal('fetch', vi.fn(async () => streamResponse(lines.join('\n'))));
  const { data, held } = await fetchAndParseM3U('http://host/a', 5000, undefined, '', undefined, undefined, 'p1', true);
  const token = held!.token;
  const ref = { store: PLAYLIST_STORE, key: 'k', timestamp: 10 } as const;
  const request = {
    token, timeoutMs: 1000, field: 'data.channels', chunkKeyPath: 'key',
    writes: [{ store: ref.store, value: { key: ref.key, timestamp: ref.timestamp, data: { channels: null } } }],
    search: { maxBytes: 1_000_000, now: 10, expiresAt: 20 },
  };
  try {
    expect(data.channels[4096]).toBeInstanceOf(LiveChannel);
    const plain = data.channels.map(plainChannel);
    expect(measureHeldValue(token)).toBe(playlistChannelsBytes(plain));
    expect(await writeHeldValue(request, async () => { throw new SearchCacheError('quota_exceeded'); }))
      .toBe('quota_exceeded');
    expect(measureHeldValue(token)).toBe(playlistChannelsBytes(plain));
    const saved: CacheWrite[] = [];
    expect(await writeHeldValue(request, async writes => { saved.push(...structuredClone(writes)); })).toBe('written');
    const [head, ...chunks] = saved.filter(w => w.store === PLAYLIST_STORE && w.value).map(w => w.value!);
    expect(joinPlaylistRecord(head, chunks)?.data).toStrictEqual({
      channels: plain, chunkCount: 2, channelCount: plain.length,
    });
    const index = parseSourceIndex(ref, saved.find(w => w.store === SEARCH_INDEX_STORE)!.value!)!;
    expect(sourceIndexValue(index, 4096, 0)).toBe('ch 4096');
    expect(sourceIndexValue(index, 4097, 0)).toBe('ch 4097');
    expect(measureHeldValue(token)).toBeNull();
  } finally {
    workerTask.mockResolvedValueOnce(undefined);
    releaseHeldRecord(data.channels);
    releaseHeldValue(token);
  }
});

describe('fetchAndParseM3U header catch-up', () => {
  it('shares source ids across separately cloned worker batches and the final response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamResponse(headerPlaylist(3, []))));
    workerTask.mockImplementationOnce(async (_task, request, onChunk) => {
      const result = await fetchAndParseM3UInWorker(request as M3UWorkerRequest);
      for (const channel of result.data.channels.splice(0, 2)) {
        onChunk(structuredClone({ kind: 'channels', channels: [channel] }));
      }
      return structuredClone(result);
    });
    const received: Channel[][] = [];
    await fetchAndParseM3U(
      'http://host/p.m3u', 5000, undefined, '', undefined, undefined, 'p1', false, undefined,
      channels => received.push(channels),
    );
    expect(received.map(batch => batch.length)).toEqual([1, 1, 1]);
    const ids = received[0][0].playlistIds;
    expect(ids).toEqual(['p1']);
    expect(received.every(batch => batch.every(channel => channel.playlistIds === ids))).toBe(true);
  });

  it('streams batches under header catch-up and clears them on the page once revoked', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamResponse(headerPlaylist(1200, [
      '#EXTINF:-1 catchup-days="2",Own',
      'http://host/own.ts',
    ]))));
    const seen: Channel[][] = [];

    const result = await fetchAndParseM3U(
      'http://host/p.m3u', 5000, undefined, '', undefined, undefined, undefined, false, undefined,
      channels => seen.push(channels),
    );

    // Progressive batches arrived before the end, still carrying the header's catch-up then.
    expect(seen.length).toBeGreaterThan(2);
    expect(seen[0].length).toBeLessThanOrEqual(512);
    expect(result.catchupRevokedBefore).toBeGreaterThan(0);
    const channels = result.data.channels;
    expect(channels).toHaveLength(1201);
    expect(channels.slice(0, 1200).every(ch => ch.catchup === '' && ch.catchupDays === 0)).toBe(true);
    expect(channels[1200]).toMatchObject({ name: 'Own', catchup: 'shift', catchupDays: 2 });
    // The batches the UI already received are the same, cleared objects.
    expect(seen[0][0].catchup).toBe('');
  });

  it('clears the channels the page already has as soon as the revoke arrives', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamResponse(headerPlaylist(1200, [
      '#EXTINF:-1 catchup-days="2",Own',
      'http://host/own.ts',
    ]))));
    const seen: Channel[][] = [];
    let clearedOnArrival: boolean | null = null;
    workerTask.mockImplementation(async (_task, request, onChunk) => {
      const result = await fetchAndParseM3UInWorker(request as M3UWorkerRequest, (chunk) => {
        onChunk(structuredClone(chunk));
        if (chunk.kind === 'catchupRevoked') {
          clearedOnArrival = seen.flat().slice(0, chunk.before).every(ch => ch.catchup === '');
        }
      });
      // The early message alone does it.
      return structuredClone({ ...result, catchupRevokedBefore: undefined });
    });

    const result = await fetchAndParseM3U(
      'http://host/p.m3u', 5000, undefined, '', undefined, undefined, undefined, false, undefined,
      channels => seen.push(channels),
    );

    expect(clearedOnArrival).toBe(true);
    expect(result.data.channels.slice(0, 1200).every(ch => ch.catchup === '')).toBe(true);
  });

  it('clears the copies the worker holds for the cache write', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamResponse(headerPlaylist(1200, [
      '#EXTINF:-1 catchup-days="2",Own',
      'http://host/own.ts',
    ]))));
    const chunks: M3UWorkerChunk[] = [];
    let response: M3UWorkerResponse | null = null;
    const held: Channel[][] = [];
    const holdValues = await import('../workers/held-values');
    vi.spyOn(holdValues, 'holdBatches').mockImplementation((batches) => {
      held.push(...(batches as Channel[][]));
      return 'token';
    });

    response = await fetchAndParseM3UInWorker(
      { url: 'http://host/p.m3u', timeout: 5000, holdChannels: true },
      chunk => chunks.push(structuredClone(chunk)),
    );

    // Two full batches went out before the revoking channel; the rest were still parsing.
    expect(response.catchupRevokedBefore).toBe(1024);
    const sent = chunks.flatMap(chunk => chunk.kind === 'channels' ? chunk.channels : []);
    expect(sent.slice(0, 1024).every(ch => ch.catchup === 'shift')).toBe(true);
    expect(sent.slice(1024, 1200).every(ch => ch.catchup === '')).toBe(true);
    const heldChannels = held.flat();
    expect(heldChannels).toHaveLength(1201);
    expect(heldChannels.slice(0, 1200).every(ch => ch.catchup === '')).toBe(true);
    expect(heldChannels[1200].catchup).toBe('shift');
  });

  it('keeps header catch-up when no channel has its own attribute', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamResponse(headerPlaylist(1200, []))));
    const result = await fetchAndParseM3U('http://host/p.m3u', 5000);
    expect(result.catchupRevokedBefore).toBeUndefined();
    expect(result.data.channels.every(ch => ch.catchup === 'shift' && ch.catchupDays === 7)).toBe(true);
  });

  it('collects a chunk larger than the call stack allows to spread', async () => {
    const big = Array.from({ length: 300_000 }, (_, i) => ({ name: `c${String(i)}` }) as Channel);
    workerTask.mockImplementationOnce(async (_task, _request, onChunk) => {
      onChunk({
        kind: 'channels', channels: big, inputBytes: 0, chunks: 1, channelsEmitted: big.length, channelsDropped: 0,
      });
      return {
        data: { channels: [], groups: [], epgUrl: '', epgUrls: [], headerAttributes: {}, format: 'extended-m3u', issues: [] },
        metrics: { transport: 'stream', filter: 'none', inputBytes: 0, chunks: 1, channelsKept: big.length, channelsDropped: 0, elapsedMs: 0 },
      };
    });
    const result = await fetchAndParseM3U('http://host/p.m3u', 5000);
    expect(result.data.channels).toHaveLength(300_000);
  });
});
