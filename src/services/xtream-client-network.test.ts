import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { faultFetch } from '../test/fault-fetch';
import { XtreamPanel, type FullPanelOptions } from '../test/xtream/panel';
import type { XtreamReferenceProfile } from '../test/xtream/live';
import { parseM3U } from '../parsers/m3u-parser';
import { parseXMLTVWithStats } from '../parsers/xmltv-parser';
import { xtreamEpgUrl, xtreamPlaylistUrl } from '../utils/xtream-url';
import { LegacyAbortController } from '../test/legacy-fetch';
import type { Fault } from '../test/fault-plan';
import { createXtreamClient, loadLiveStreamsCatalog } from './xtream-client';
import { CONFIG } from '../config';

// Exercise the real download stack without starting the Playwright HTTP server.

const creds = { baseUrl: 'http://host:8080', username: 'u1', password: 'p1' };
const ACCOUNT = 'http://host:8080/player_api.php?username=u1&password=p1';
const LIVE = `${ACCOUNT}&action=get_live_streams`;

let warn: MockInstance<typeof console.warn>;

function failureCodes(): string[] {
  return warn.mock.calls
    .map(args => args.join(' '))
    .filter(line => line.includes('event=xtream.request.failed'))
    .map(line => /code=(\w+)/.exec(line)?.[1] ?? '');
}

async function settle<T>(promise: Promise<T>, ms: number): Promise<T | 'pending'> {
  let result: T | 'pending' = 'pending';
  void promise.then(value => { result = value; });
  await vi.advanceTimersByTimeAsync(ms);
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function usePanel(config: XtreamReferenceProfile | FullPanelOptions, delayMs = 0): void {
  const panel = new XtreamPanel(creds.baseUrl, config);
  vi.stubGlobal('fetch', faultFetch(url => {
    const reply = panel.response(new URL(url));
    return reply && { status: reply.status, headers: { 'content-type': reply.contentType }, body: reply.body, delayMs };
  }));
}

describe('XtreamClient over the shared reference panel', () => {
  it('matches the live catalog and archive with the playlist and XMLTV guide', async () => {
    usePanel({ profile: 'full', account: { allowed_output_formats: ' TS, M3U8 ' } });
    const client = createXtreamClient(creds);
    const account = await client.getAccountInfo();
    expect(account?.allowedOutputFormats).toEqual(['ts', 'm3u8']);
    const [channel] = await client.getLiveStreams();
    const playlist = await fetch(xtreamPlaylistUrl(creds));
    expect(parseM3U(await playlist.text()).channels[0]).toMatchObject({
      id: channel.epgChannelId, name: channel.name,
    });
    const xml = await fetch(xtreamEpgUrl(creds));
    const guide = parseXMLTVWithStats(await xml.text(), { nowMs: Date.UTC(2024, 2, 9, 12) }).data;
    const programs = guide.programmes[channel.epgChannelId];
    expect(programs).toHaveLength(3);
    const archive = await client.getArchiveListings(channel.streamId);
    expect(archive).toEqual(programs.map((program, index) => ({
      start: program.start.getTime() / 1000, stop: program.stop.getTime() / 1000, hasArchive: index === 0,
      title: program.title, description: 'Description ' + (index + 1),
    })));
    expect(await client.getShortEpg(channel.streamId)).toEqual(archive?.slice(1));
  });

  it('resolves secondary-category titles to movie_data and season details', async () => {
    usePanel({ profile: 'full', catalog: { ratings: 'five-based', movieDataOnly: true } });
    const client = createXtreamClient(creds);
    const [movie] = await client.getVodStreams('3');
    expect(movie).toMatchObject({ categoryIds: ['1', '3'], rating: '8.4' });
    expect(await client.getVodInfo(movie.streamId)).toMatchObject({
      plot: 'Alternate movie plot 10', rating: '8.4', containerExtension: 'mp4',
    });
    const [series] = await client.getSeries('4');
    expect(series.categoryIds).toEqual(['2', '4']);
    const detail = await client.getSeriesInfo(series.seriesId);
    expect(detail?.seasons).toEqual([1, 2]);
    expect(detail?.episodesBySeason[2][0]).toMatchObject({
      id: '21', season: 2, subtitles: [{ url: creds.baseUrl + '/sub1.srt' }],
    });
  });
});

describe('XtreamClient over a failing panel', () => {
  it.each([401, 403, 503])('gives no account info for a %i', async (status) => {
    vi.stubGlobal('fetch', faultFetch({ [ACCOUNT]: { status, body: 'denied' } }));

    expect(await createXtreamClient(creds).getAccountInfo()).toBeNull();
    expect(failureCodes()).toEqual(['request_failed']);
  });

  it('gives no account info when the panel cannot be reached', async () => {
    vi.stubGlobal('fetch', faultFetch({ [ACCOUNT]: { networkError: true } }));

    expect(await createXtreamClient(creds).getAccountInfo()).toBeNull();
    expect(failureCodes()).toEqual(['request_failed']);
  });

  it.each<[string, Fault]>([
    ['never answers', { hang: true }],
    ['stalls after its headers', { body: '{"user_info":{"auth":1}}', stallAfterBytes: 5 }],
  ])('gives up on an account check whose panel %s', async (_name, fault) => {
    vi.stubGlobal('fetch', faultFetch({ [ACCOUNT]: fault }));

    expect(await settle(createXtreamClient(creds).getAccountInfo(), 15_000)).toBeNull();
    expect(failureCodes()).toEqual(['timeout']);
  });

  it('gives up on an account check that stalls after its headers on webOS 4', async () => {
    vi.stubGlobal('AbortController', LegacyAbortController);
    vi.stubGlobal('fetch', faultFetch({ [ACCOUNT]: { body: '{"user_info":{"auth":1}}', stallAfterBytes: 5 } }));

    expect(await settle(createXtreamClient(creds).getAccountInfo(), 15_000)).toBeNull();
    expect(failureCodes()).toEqual(['timeout']);
  });

  it.each<[string, Fault, string]>([
    ['a 503', { status: 503 }, 'request_failed'],
    ['a connection cut partway', { body: '[{"stream_id":1,"name":"Alpha"}]', resetAfterBytes: 10 }, 'request_failed'],
    ['a list cut short', { body: '[{"stream_id":1,"na' }, 'invalid_json'],
    ['no answer', { hang: true }, 'timeout'],
  ])('reports the Live catalog unavailable after %s', async (_name, fault, code) => {
    vi.stubGlobal('fetch', faultFetch({ [LIVE]: fault }));

    expect(await settle(createXtreamClient(creds).getLiveStreamsResult(), 30_000))
      .toEqual({ available: false, streams: [] });
    expect(failureCodes()).toEqual([code]);
  });

  it('finishes a Live catalog that keeps downloading past 30 seconds, including the API retry', async () => {
    const body = '[{"stream_id":1},{"stream_id":2}]';
    vi.stubGlobal('fetch', faultFetch({ [LIVE]: { body, chunkSize: 10, chunkDelayMs: 11000 } }));
    const client = createXtreamClient(creds);
    const pending = Promise.all([
      loadLiveStreamsCatalog({ url: LIVE, timeout: 30000, maxBytes: 1024 }),
      client.getLiveStreamsResult(),
      client.getLiveStreams(),
    ]);
    const streams = [{ streamId: '1' }, { streamId: '2' }];
    expect(await settle(pending, 30000)).toBe('pending');
    expect(await settle(pending, 15000)).toMatchObject([
      { available: true, streams }, { available: true, streams }, streams,
    ]);
  });

  it('discards partial Live rows when the worker download stalls on webOS 4', async () => {
    vi.stubGlobal('AbortController', LegacyAbortController);
    vi.stubGlobal('fetch', faultFetch({ [LIVE]: { body: '[{"stream_id":1},', stallAfterBytes: 17 } }));
    const pending = loadLiveStreamsCatalog({ url: LIVE, timeout: 30000, maxBytes: 1024 });
    expect(await settle(pending, 30000)).toMatchObject({ available: false, streams: [], failure: 'timeout' });
  });

  it('bounds the total Live download even when the panel keeps trickling bytes', async () => {
    vi.stubGlobal('fetch', faultFetch({ [LIVE]: {
      body: '[{"stream_id":1,"name":"Alpha"}]', chunkSize: 1, chunkDelayMs: 22000,
    } }));
    const pending = loadLiveStreamsCatalog({ url: LIVE, timeout: 30000, maxBytes: 1024 });
    const cap = CONFIG.XTREAM.WHOLE_CATALOG_TIMEOUT_MS;
    expect(await settle(pending, cap - 1)).toBe('pending');
    expect(await settle(pending, 1)).toMatchObject({ available: false, streams: [], failure: 'timeout' });
  });

  it('keeps the Live byte limit when the first row already parsed', async () => {
    vi.stubGlobal('fetch', faultFetch({ [LIVE]: { body: '[{"stream_id":1},{"stream_id":2}]', chunkSize: 17 } }));
    const result = await loadLiveStreamsCatalog({ url: LIVE, timeout: 30000, maxBytes: 20, forPlaylist: {} });
    expect(result).toEqual({ available: false, streams: [], failure: 'too_large' });
  });

  it('propagates an account switch during a Live API retry instead of returning an empty list', async () => {
    const abort = new AbortController();
    vi.stubGlobal('AbortController', LegacyAbortController);
    vi.stubGlobal('fetch', faultFetch({ [LIVE]: { body: '[{"stream_id":1},', stallAfterBytes: 17 } }));
    const pending = createXtreamClient(creds).getLiveStreams(abort.signal);
    await vi.advanceTimersByTimeAsync(1);
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    expect(failureCodes()).toEqual([]);
  });

  it('loads a Live catalog once the panel answers after a slow start', async () => {
    usePanel('uncategorized-hls', 5000);

    const result = await settle(createXtreamClient(creds).getLiveStreamsResult(), 6000);

    expect(result).toMatchObject({ available: true, streams: [{ streamId: '201', name: 'Alpha' }] });
  });
});
