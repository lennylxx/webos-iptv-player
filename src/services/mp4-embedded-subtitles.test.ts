import { afterEach, describe, expect, it, vi } from 'vitest';
import { movie, box, tx3g, styleRecord } from '../../e2e/fixtures/mp4-builder';
import { probeMedia } from './media-probe';
import { mp4SubtitleTracks } from './mp4-embedded-subtitles';
import { SAVE_DELAY_MS } from './indexed-cue-cache';
import { getCachedCatalog, setCachedCatalog } from './idb-cache';

vi.mock('./idb-cache', () => ({
  getCachedCatalog: vi.fn(), setCachedCatalog: vi.fn(), getCachedSubtitle: vi.fn(), setCachedSubtitle: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('direct MP4 subtitles', () => {
  it('retains complete audio language fields before a truncated sample table', async () => {
    const { meta } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')], {
      audio: [{ language: 'qaa', enabled: true }], textPadding: 1000,
    });
    const partial = meta.subarray(0, meta.indexOf('mp4a') + 6);
    const fetch = vi.fn(async () => new Response(new Uint8Array(partial), { status: 206 }));
    vi.stubGlobal('fetch', fetch);
    const info = await probeMedia('http://host/a.mp4', 'a');
    expect(info?.audioCodec).toBe('mp4a');
    expect(info?.audioTracks).toEqual([{ language: 'qaa', isDefault: true }]);
    expect(info?.mp4Tracks).toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('carries extended audio language and forced track roles through the same probe', async () => {
    const { meta } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')], {
      role: 'forced-subtitle', language: 'qab', audio: [
        { language: 'qaa', extended: 'qaa-AA' }, { language: 'qab', enabled: true },
      ],
    });
    const fetch = vi.fn(async () => new Response(new Uint8Array(meta), { status: 206 }));
    vi.stubGlobal('fetch', fetch);
    const info = await probeMedia('http://host/a.mp4', 'a');
    expect(info).toMatchObject({
      audioTracks: [{ language: 'qaa-AA', isDefault: false }, { language: 'qab', isDefault: true }],
      mp4Tracks: [{ description: { language: 'qab', isForced: true } }],
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('keeps video info but never caches a subtitle timeline from a truncated edit list', async () => {
    const { meta } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')], { editDuration: 3500, editsLast: true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(meta.subarray(0, -1)), { status: 206 })));
    const info = await probeMedia('http://host/a.mp4', 'a');
    expect(info?.videoCodec).toBe('avc1');
    expect(info?.mp4Tracks).toBeUndefined();
    expect(vi.mocked(setCachedCatalog).mock.calls[0][1]).not.toHaveProperty('mp4Tracks');
  });

  it('applies an edit identically when the movie header follows the tracks', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const probe = async (movieHeaderLast: boolean) => {
      const { meta } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')], { editDuration: 3500, movieHeaderLast });
      fetch.mockResolvedValueOnce(new Response(new Uint8Array(meta), { status: 206 }));
      return (await probeMedia('http://host/a.mp4', 'a'))?.mp4Tracks;
    };
    const expected = await probe(false);
    expect(expected?.[0].samples[0]).toMatchObject({ start: 3, end: 3.5 });
    expect(await probe(true)).toEqual(expected);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('saves an empty WebVTT sample in a later playback window without rendering it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const url = 'http://host/a.mp4';
    const index = [{
      description: { number: 7, language: '', name: '', isDefault: false, isForced: false, mp4Codec: 'wvtt' as const },
      samples: [{ start: 600, end: 601, size: 8, offset: 100 }],
    }];
    let data: string | null = null;
    const store = { get: async () => data, set: async (_key: string, value: string) => { data = value; } };
    const fetch = vi.fn(async () => new Response(new Uint8Array(box('vtte')), { status: 206 }));
    vi.stubGlobal('fetch', fetch);
    const open = () => mp4SubtitleTracks(url, index, 'a', new AbortController().signal, store);
    const [track] = await open();
    const render = vi.fn();
    track.subscribe(render);
    track.focus(600);
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS + 1);
    expect(render).not.toHaveBeenCalled();
    track.stop();
    const [replay] = await open();
    replay.focus(600);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledOnce();
    replay.stop();
  });

  it('keeps the video badges without offering sample reads when the server ignores Range', async () => {
    const { meta } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')]);
    const fetch = vi.fn(async () => new Response(new Uint8Array(meta), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const info = await probeMedia('http://host/a.mov', 'a');
    expect(info?.videoCodec).toBe('avc1');
    expect(info?.mp4Tracks).toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('uses the existing tail probe for a movie whose index follows the media', async () => {
    const { meta } = movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')], { tail: true });
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(new Uint8Array(16), { status: 206, headers: { 'Content-Range': 'bytes 0-15/3000000' } }))
      .mockResolvedValueOnce(new Response(new Uint8Array(meta), { status: 206 }));
    vi.stubGlobal('fetch', fetch);
    const info = await probeMedia('http://host/a.m4v', 'a');
    expect(info?.mp4Tracks?.[0].samples[0]).toMatchObject({ offset: 8, start: 0, end: 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['tx3g', 'wvtt'])('shares the media probe, fetches only selected %s samples and reuses them on replay', async codec => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const packet = (s: string) => codec === 'tx3g' ? tx3g(s) : box('vttc', box('payl', Buffer.from(s)));
    const first = codec === 'tx3g'
      ? tx3g('A\u{1f600}<i>Alpha</i>', styleRecord(2, 5, 3, 36, 0xffff00ff))
      : Buffer.concat([box('vttc', box('sttg', Buffer.from('line:20% align:start')), box('payl', Buffer.from('Charlie'))),
          packet('<i>Alpha</i>')]);
    const last = packet('Bravo');
    const { meta, mdat, start } = movie([first, tx3g(''), last], {
      codec, defaultStyle: codec === 'tx3g' ? styleRecord(0, 0, 4) : undefined,
    });
    const file = Buffer.concat([meta, mdat]);
    const url = 'http://host/a.mp4';
    let data: string | null = null;
    const store = { get: async () => data, set: async (_key: string, value: string) => { data = value; } };
    const ranges: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const range = new Headers(init.headers).get('Range')!;
      ranges.push(range);
      const [, a, b] = /bytes=(\d+)-(\d*)/.exec(range)!;
      const end = b ? Number(b) + 1 : meta.length;
      return new Response(new Uint8Array(file.subarray(Number(a), end)), {
        status: 206, headers: { 'Content-Range': `bytes ${a}-${end - 1}/${file.length}` },
      });
    }));
    const signal = new AbortController().signal;
    const info = await probeMedia(url, 'a');
    expect(info?.videoCodec).toBe('avc1');
    const [track] = await mp4SubtitleTracks(url, info!.mp4Tracks!, 'a', signal, store);
    expect(ranges).toEqual(['bytes=0-']);
    track.focus(0);
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS + 4000);
    const lines = await track.done;
    if (codec === 'tx3g') {
      expect(lines.map(c => c.text)).toEqual([
        '<u>A\u{1f600}</u><c.tx-ffff00ff-150><b><i>&lt;i&gt;</i></b></c><u>Alpha&lt;/i&gt;</u>', '<u>Bravo</u>',
      ]);
    } else {
      expect(lines).toEqual([
        { start: 0, end: 1, text: 'Charlie', settings: { line: 20, snapToLines: false, align: 'start' } },
        { start: 0, end: 1, text: '<i>Alpha</i>' },
        { start: 2.5, end: 4, text: 'Bravo' },
      ]);
    }
    expect(ranges[1]).toBe(`bytes=${start}-${start + first.length - 1}`);
    expect(ranges.at(-1)).toBe(`bytes=${start + 4096}-${start + 4095 + last.length}`);
    track.stop();
    ranges.length = 0;
    const [key, cached] = vi.mocked(setCachedCatalog).mock.calls[0];
    vi.mocked(getCachedCatalog).mockResolvedValue({ key, data: cached, timestamp: 0 });
    const renewed = url + '?token=changed';
    const replay = await probeMedia(renewed, 'a');
    const [again] = await mp4SubtitleTracks(renewed, replay!.mp4Tracks!, 'a', signal, store);
    again.focus(0);
    await expect(again.done).resolves.toEqual(lines);
    expect(ranges).toEqual([]);
    again.stop();
    const replaced = 'http://host/b.mp4';
    const [other] = await mp4SubtitleTracks(replaced, replay!.mp4Tracks!, 'a', signal, store);
    expect(other.loaded).toEqual([]);
    other.stop();
  });

  it('reprobes a replaced path but not a renewed token on the same item', async () => {
    const headers = [0, 512].map(padding => movie([tx3g('Alpha'), tx3g(''), tx3g('Bravo')], { padding }).meta);
    const fetch = vi.fn(async () => new Response(new Uint8Array(headers.shift()!), { status: 206 }));
    vi.stubGlobal('fetch', fetch);
    const a = await probeMedia('http://host/a.mp4?token=one', 'same-item');
    const [key, data] = vi.mocked(setCachedCatalog).mock.calls[0];
    vi.mocked(getCachedCatalog).mockImplementation(async k => k === key ? { key, data, timestamp: 0 } : null);
    await probeMedia('http://host/a.mp4?token=two', 'same-item');
    expect(fetch).toHaveBeenCalledOnce();
    const b = await probeMedia('http://host/b.mp4', 'same-item');
    expect(b!.mp4Tracks![0].samples[0].offset).toBe(a!.mp4Tracks![0].samples[0].offset + 512);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
