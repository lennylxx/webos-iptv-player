import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOOKAHEAD_S, MAX_FAILURES } from './indexed-subtitles';
import {
  HEADER_BYTES,
  probeMkvSubtitles,
  type MkvTrackCues,
  type ProbeOptions,
} from './mkv-embedded-subtitles';
import { buildMkv, el, ID, type TestBlock, type TestMkvOptions, type TestTrack } from '../test/mkv-builder';
import { SAVE_DELAY_MS } from './indexed-cue-cache';

const URL_1 = 'http://host/movie/1.mkv';
const VIDEO: TestTrack = { number: 1, type: 1, codec: 'V_MPEG4/ISO/AVC' };
const TEXT_1: TestTrack = { number: 2, type: 17, codec: 'S_TEXT/UTF8', name: 'Track 1', language: 'l1' };
const TEXT_2: TestTrack = { number: 3, type: 17, codec: 'S_TEXT/UTF8', language: 'l2' };
const FAST: ProbeOptions = { delayMs: 0, gapMs: 0 };

// One block every 10 s on track 2, from 10 s to 60 s.
const BLOCKS: TestBlock[] = [1, 2, 3, 4, 5, 6].map(n => ({
  track: 2, time: n * 10000, duration: 2000, text: `Line ${n}`,
}));

type Answer = (url: string, start: number, end: number, signal?: AbortSignal | null) =>
  Response | null | Promise<Response | null>;

let fetchMock: ReturnType<typeof vi.fn>;
let requests: Array<{ url: string; start: number; at: number }>;
let open = 0;
let maxOpen = 0;

// Serves `file` by its Range header; `answer` may replace any response.
function serve(file: Uint8Array, answer: Answer = () => null): void {
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    const range = new Headers(init?.headers).get('Range') ?? '';
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(range) ?? [];
    const start = Number(a);
    const end = Math.min(Number(b), file.length - 1);
    requests.push({ url: input, start, at: Date.now() });
    open++;
    maxOpen = Math.max(maxOpen, open);
    try {
      return await answer(input, start, end, init?.signal) ?? new Response(file.slice(start, end + 1), { status: 206 });
    } finally {
      open--;
    }
  });
}

function isBlock(mkv: { cuesPosition: number }, start: number): boolean {
  return start > 0 && start < mkv.cuesPosition;
}

function serveRanges(file: Uint8Array): void {
  serve(file, (_, start, end) => start >= file.length ? new Response(null, { status: 416 })
    : new Response(file.slice(start, end + 1), {
      status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${file.length}` },
    }));
}

// Makes the SeekHead's only pointer name `position`.
function repoint(bytes: Uint8Array, position: number): void {
  new DataView(bytes.buffer).setUint32(bytes.indexOf(ID.SeekPosition & 0xff) + 2, position);
}
const PAST_END = 0x7fffffff;

function trackOf(result: Awaited<ReturnType<typeof probeMkvSubtitles>>, number = 2): MkvTrackCues {
  if (result.outcome !== 'found') throw new Error(result.outcome);
  return result.tracks.find(cues => cues.track.number === number)!;
}

function warnings(event: string): string[] {
  return vi.mocked(console.warn).mock.calls.map(args => args.join(' ')).filter(text => text.includes(event));
}

const starts = (cues: MkvTrackCues) => cues.loaded.map(cue => cue.start).sort((a, b) => a - b);

beforeEach(() => {
  requests = [];
  open = 0;
  maxOpen = 0;
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function memoryStore() {
  const data = new Map<string, string>();
  return { data, get: async (key: string) => data.get(key) ?? null, set: async (key: string, text: string) => { data.set(key, text); } };
}

describe('saved tracks', () => {
  it('invalidates cached cues when a front index changes at the same position', async () => {
    const options = { ...FAST, cacheKey: 'a1:vod:1', store: memoryStore() };
    for (const time of [1000, 2000]) {
      const mkv = buildMkv([VIDEO, TEXT_1], [{ ...BLOCKS[0], time }], { noSeek: true, cuesFirst: true });
      serveRanges(mkv.bytes);
      const track = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, options));
      expect(requests.map(r => r.start)).toEqual([0]);
      track.focus(0);
      expect((await track.done)[0].start).toBe(time / 1000);
      track.stop();
      requests = [];
    }
  });

  it.each([0, PAST_END])('ties cached cues to the movie when its pointer stays at a stale %i', async position => {
    const options = { ...FAST, cacheKey: 'a1:vod:1', store: memoryStore() };
    const openTrack = async () => trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, options));
    for (const time of [1000, 2000]) {
      const { bytes } = buildMkv([VIDEO, TEXT_1], [{ ...BLOCKS[0], time }]);
      repoint(bytes, position);
      serveRanges(bytes);
      const track = await openTrack();
      track.focus(0);
      expect((await track.done)[0].start).toBe(time / 1000);
      track.stop();
      requests = [];
      (await openTrack()).stop();
      expect(requests.map(r => r.start)).toEqual([0]);
    }
  });

  it('never saves an incomplete range as a complete index', async () => {
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS);
    serve(mkv.bytes, (_, start, end) => start === mkv.cuesPosition && end === mkv.bytes.length - 1
      ? new Response(mkv.bytes.slice(start, end - 20), { status: 206 }) : null);
    const store = memoryStore();
    const result = await probeMkvSubtitles(URL_1, new AbortController().signal, { ...FAST, cacheKey: 'a1:vod:1', store });
    expect(result.outcome).toBe('no_index');
    expect(store.data.size).toBe(0);
  });

  it('invalidates cached ASS dialogue when an equal-length header changes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const options = { ...FAST, cacheKey: 'a1:vod:1', store: memoryStore() };
    const openTrack = async (n: number) => {
      const track = { ...TEXT_1, codec: 'S_TEXT/ASS', codecPrivate: `[Script Info]\nTitle: Film ${n}` };
      const text = `0,0,Default,,0,0,0,,Line ${n}`;
      serve(buildMkv([VIDEO, track], [{ track: 2, time: 0, duration: 1000, text }]).bytes);
      requests = [];
      const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, options));
      cues.focus(0);
      expect((await cues.done)[0].text).toBe(text);
      cues.stop();
      await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    };
    await openTrack(1);
    await openTrack(1);
    expect(requests.map(r => r.start)).toEqual([0]);
    await openTrack(2);
    expect(requests.length).toBeGreaterThan(1);
  });

  it('reads only the file\'s front when the same film opens again, and shows the cues read before', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const mkv = buildMkv([VIDEO, TEXT_1, TEXT_2], [...BLOCKS, { track: 3, time: 5000, text: 'Other' }]);
    serve(mkv.bytes);
    const store = memoryStore();
    const options = { ...FAST, cacheKey: 'a1:vod:1', store };
    const first = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, options));
    first.focus(0);
    await first.done;
    first.stop();
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    requests = [];

    const result = await probeMkvSubtitles(URL_1, new AbortController().signal, options);
    const again = trackOf(result);

    expect(requests.map(r => r.start)).toEqual([0]);
    expect(starts(again)).toEqual([10, 20, 30, 40, 50, 60]);
    await expect(again.done).resolves.toHaveLength(6);
    // The other track's index came back too; its cue loads on show.
    const other = trackOf(result, 3);
    other.focus(0);
    await expect(other.done).resolves.toEqual([expect.objectContaining({ text: 'Other' })]);
    expect(requests.filter(r => isBlock(mkv, r.start))).toHaveLength(1);
    expect(vi.mocked(console.log).mock.calls.map(args => args.join(' ')).join('\n')).toContain('saved=yes');
  });

  it('ignores what it saved from a file that has since changed', async () => {
    const store = memoryStore();
    const options = { ...FAST, cacheKey: 'a1:vod:1', store };
    serve(buildMkv([VIDEO, TEXT_1], BLOCKS).bytes);
    trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, options)).stop();
    const replaced = buildMkv([VIDEO, TEXT_1], BLOCKS.slice(0, 3));
    serve(replaced.bytes);
    requests = [];

    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, options));

    expect(cues.size).toBe(3);
    expect(requests.map(r => r.start)).toEqual([0, replaced.cuesPosition, replaced.cuesPosition]);
  });

  it('probes as usual when the saved data is unreadable', async () => {
    const store = memoryStore();
    store.data.set('mkv:a1:vod:1', '{not json');
    serve(buildMkv([VIDEO, TEXT_1], BLOCKS).bytes);

    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, { ...FAST, cacheKey: 'a1:vod:1', store }));

    expect(cues.size).toBe(6);
    expect(JSON.parse(store.data.get('mkv:a1:vod:1')!)).toMatchObject({ v: 1 });
    expect(warnings('event=vod.subtitle.cache.failed')).toEqual([expect.stringContaining('container=mkv operation=read')]);
  });

  it('reports a cache write failure once without leaking the error or item key', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = memoryStore();
    store.set = async () => { throw new Error('private-error'); };
    serve(buildMkv([VIDEO, TEXT_1], BLOCKS).bytes);
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, { ...FAST, cacheKey: 'private-key', store }));
    cues.focus(0);
    await cues.done;
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    const events = warnings('event=vod.subtitle.cache.failed');
    expect(events).toEqual([expect.stringContaining('container=mkv operation=write')]);
    expect(events[0]).not.toContain('private');
  });
});

describe('probeMkvSubtitles', () => {
  it('finds the indexed text tracks without loading their cues', async () => {
    const mkv = buildMkv([VIDEO, TEXT_1, TEXT_2], [...BLOCKS, { track: 3, time: 5000, text: 'Other' }]);
    serve(mkv.bytes);

    const result = await probeMkvSubtitles(URL_1, new AbortController().signal, FAST);

    expect(trackOf(result).track).toMatchObject({ number: 2, name: 'Track 1', language: 'l1' });
    expect(trackOf(result).size).toBe(6);
    expect(trackOf(result, 3).size).toBe(1);
    // The header, the Cues' length, and the Cues.
    expect(requests.map(r => r.start)).toEqual([0, mkv.cuesPosition, mkv.cuesPosition]);
    expect(vi.mocked(console.log).mock.calls.map(args => args.join(' ')).join('\n'))
      .toContain('event=vod.subtitle.embedded outcome=found tracks=2 forced=0');
  });

  it('takes forced tracks from the file\'s flag alone, and names the audio tracks', async () => {
    const short: TestTrack = { number: 3, type: 17, codec: 'S_TEXT/UTF8', language: 'l2' };
    const flagged: TestTrack = { number: 4, type: 17, codec: 'S_TEXT/UTF8', language: 'l1', forced: true };
    const audio: TestTrack = { number: 5, type: 2, codec: 'A_AC3', language: 'l2' };
    serve(buildMkv([VIDEO, audio, TEXT_1, short, flagged], [
      ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => ({ track: 2, time: n * 1000, text: `Line ${n}` })),
      { track: 3, time: 1500, text: 'Sign 1' },
      ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => ({ track: 4, time: n * 1000 + 100, text: `Full ${n}` })),
    ]).bytes);

    const result = await probeMkvSubtitles(URL_1, new AbortController().signal, FAST);

    expect([2, 3, 4].map(n => trackOf(result, n).track.isForced)).toEqual([false, false, true]);
    expect(result).toMatchObject({ audioTracks: [{ language: 'l2', isDefault: true }] });
    expect(vi.mocked(console.log).mock.calls.map(args => args.join(' ')).join('\n'))
      .toContain('event=vod.subtitle.embedded outcome=found tracks=3 forced=1');
  });

  it('waits for the video to open the file first, and reads nothing once canceled', async () => {
    serve(buildMkv([VIDEO, TEXT_1], BLOCKS).bytes);
    const started = Date.now();

    const result = probeMkvSubtitles(URL_1, new AbortController().signal, { delayMs: 40, gapMs: 0 });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(requests).toEqual([]);
    await result;
    expect(requests[0].at - started).toBeGreaterThanOrEqual(35);

    requests = [];
    const canceled = new AbortController();
    const pending = probeMkvSubtitles(URL_1, canceled.signal, { delayMs: 40, gapMs: 0 });
    canceled.abort();
    await expect(pending).resolves.toEqual({ outcome: 'failed' });
    expect(requests).toEqual([]);
  });

  it('follows a second SeekHead to the Cues', async () => {
    serve(buildMkv([VIDEO, TEXT_1], BLOCKS, { secondSeekHead: true }).bytes);

    const result = await probeMkvSubtitles(URL_1, new AbortController().signal, FAST);

    expect(trackOf(result).size).toBe(6);
    expect(requests).toHaveLength(4);
  });

  it('uses the final Cues without a pointer and remembers them for the next play', async () => {
    const mkv = buildMkv([VIDEO, TEXT_1], [
      ...BLOCKS, { track: 1, time: 70000, text: 'x'.repeat(5 * HEADER_BYTES) },
    ], { noSeek: true });
    serveRanges(mkv.bytes);
    const options = { ...FAST, cacheKey: 'a1:vod:1', store: memoryStore() };
    const openTrack = async () => trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, options));
    const track = await openTrack();
    expect(track.size).toBe(6);
    expect(requests).toHaveLength(2);
    expect(requests[1].start).toBeGreaterThan(HEADER_BYTES);
    track.focus(0);
    expect((await track.done).map(cue => cue.text)).toEqual(BLOCKS.map(block => block.text));
    track.stop();

    requests = [];
    (await openTrack()).stop();
    expect(requests.map(r => r.start)).toEqual([0]);

    serveRanges(buildMkv([VIDEO, TEXT_1], BLOCKS.slice(0, 2), { noSeek: true }).bytes);
    requests = [];
    const replacement = await openTrack();
    expect(replacement.size).toBe(2);
    expect(requests.map(r => r.start)).toEqual([0]);
    replacement.stop();
  });

  it('does not guess the end of a file of unknown size', async () => {
    serve(buildMkv([VIDEO, TEXT_1], BLOCKS, { noSeek: true }).bytes);
    await expect(probeMkvSubtitles(URL_1, new AbortController().signal, FAST)).resolves.toEqual({ outcome: 'no_index' });
    expect(requests).toHaveLength(1);
  });

  it('joins a final index split across the front and the tail without reading bytes twice', async () => {
    const blocks = [...BLOCKS, { track: 1, time: 70000, text: '' }];
    const build = () => buildMkv([VIDEO, TEXT_1], blocks, { noSeek: true });
    blocks[blocks.length - 1].text = 'x'.repeat(HEADER_BYTES - build().cuesPosition - 16);
    const { bytes, cuesPosition } = build();
    expect(cuesPosition).toBeLessThan(HEADER_BYTES);
    expect(bytes.length).toBeGreaterThan(HEADER_BYTES);
    serveRanges(bytes);
    const track = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));
    expect(track.size).toBe(6);
    expect(requests.map(r => r.start)).toEqual([0, HEADER_BYTES]);
    track.stop();
  });

  it('stops after one bounded tail read if there is no index', async () => {
    const { bytes } = buildMkv([VIDEO, TEXT_1], [
      { track: 1, time: 0, text: 'x'.repeat(5 * HEADER_BYTES) },
    ], { omitCues: true });
    serveRanges(bytes);
    await expect(probeMkvSubtitles(URL_1, new AbortController().signal, FAST)).resolves.toEqual({ outcome: 'no_index' });
    expect(requests.map(r => r.start)).toEqual([0, bytes.length - 512 * 1024]);
  });

  it('rejects a truncated index even if some cue points survived', async () => {
    const { bytes } = buildMkv([VIDEO, TEXT_1], BLOCKS, { noSeek: true });
    serveRanges(bytes.slice(0, -1));
    await expect(probeMkvSubtitles(URL_1, new AbortController().signal, FAST)).resolves.toEqual({ outcome: 'no_index' });
    expect(requests).toHaveLength(1);
  });

  it('ignores an index inside an attachment when the Segment boundaries are available', async () => {
    const outer = buildMkv([VIDEO, TEXT_1], BLOCKS, { omitCues: true });
    const inner = buildMkv([VIDEO, TEXT_1], BLOCKS);
    const attachment = el(0x1941a469, [el(0x61a7, [el(0x465c, inner.bytes)])]);
    serveRanges(el(ID.Segment, [outer.bytes.subarray(outer.segmentStart), attachment]));
    await expect(probeMkvSubtitles(URL_1, new AbortController().signal, FAST)).resolves.toEqual({ outcome: 'no_index' });
  });

  it.each<[string, number, TestMkvOptions?]>([
    ['names another element', 0],
    ['lies past the end of the file', PAST_END],
    ['to a second SeekHead lies past the end of the file', PAST_END, { secondSeekHead: true }],
  ])('recovers the final index if the pointer %s', async (_, position, layout) => {
    const { bytes } = buildMkv([VIDEO, TEXT_1], BLOCKS, layout);
    repoint(bytes, position);
    serveRanges(bytes);
    expect(trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST)).size).toBe(6);
  });

  it('reports a file with no text subtitles', async () => {
    serve(buildMkv([VIDEO, { number: 2, type: 17, codec: 'S_HDMV/PGS' }], []).bytes);
    await expect(probeMkvSubtitles(URL_1, new AbortController().signal, FAST)).resolves.toEqual({ outcome: 'none' });
    expect(vi.mocked(console.log).mock.calls.map(args => args.join(' ')).join('\n'))
      .toContain('event=vod.subtitle.embedded outcome=none');
  });

  it('reports subtitles the file does not index', async () => {
    serve(buildMkv([VIDEO, TEXT_1], BLOCKS, { noRelative: true }).bytes);
    await expect(probeMkvSubtitles(URL_1, new AbortController().signal, FAST)).resolves.toEqual({ outcome: 'no_index' });
  });

  it('fails without reading on when the server ignores the range', async () => {
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS);
    serve(mkv.bytes, () => new Response(mkv.bytes.slice(), { status: 200 }));

    await expect(probeMkvSubtitles(URL_1, new AbortController().signal, FAST)).resolves.toEqual({ outcome: 'failed' });
    expect(requests).toHaveLength(1);
    expect(warnings('event=vod.subtitle.embedded ')).toEqual([
      expect.stringContaining('outcome=failed reason=http_200'),
    ]);
  });
});

describe('MkvTrackCues', () => {
  it.each(['select', 'seek', 'offset'])('loads a long ASS sign still active after %s but skips expired signs', async action => {
    const header = '[Script Info]\n[Project]\nTitle: ignored\n[V4+ Styles]\nFormat: Name, Alignment\nStyle: Top,8';
    const track = { ...TEXT_1, codec: 'S_TEXT/ASS', codecPrivate: header };
    const mkv = buildMkv([VIDEO, track], [
      { track: 2, time: 0, cueDuration: 30000, text: '1,0,Top,,0,0,0,,Alpha' },
      { track: 2, time: 1000, cueDuration: 1000, text: '2,0,Top,,0,0,0,,Bravo' },
      { track: 2, time: 2000, text: '3,0,Top,,0,0,0,,Charlie' },
    ]);
    serve(mkv.bytes);
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));
    if (action !== 'select') cues.focus(30);
    if (action === 'offset') cues.advance(29);
    else cues.focus(15);
    await vi.waitFor(() => expect(starts(cues)).toEqual([0]));
    expect(cues.loaded[0].end).toBe(30);
    expect(requests.filter(r => isBlock(mkv, r.start))).toHaveLength(1);
    expect(cues.assHeader).toContain('Style: Top,8');
    expect(cues.assHeader).not.toContain('ignored');
  });

  it('loads only the window ahead of playback, then more as it moves on', async () => {
    const step = LOOKAHEAD_S / 2;
    const blocks = [0, 1, 2, 3, 4].map(n => ({ track: 2, time: n * step * 1000, duration: 1000, text: `Line ${n + 1}` }));
    serve(buildMkv([VIDEO, TEXT_1], blocks).bytes);
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));

    cues.focus(0);
    await vi.waitFor(() => expect(starts(cues)).toEqual([0, step, 2 * step]));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(starts(cues)).toHaveLength(3);

    cues.advance(2 * step);
    await expect(cues.done).resolves.toHaveLength(5);
  });

  it('loads from a seek, and the blocks before it once playback goes back there', async () => {
    serve(buildMkv([VIDEO, TEXT_1], BLOCKS).bytes);
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));
    const arrived: number[] = [];
    cues.subscribe(added => arrived.push(...added.map(cue => cue.start)));

    cues.focus(45);
    await vi.waitFor(() => expect(arrived).toEqual([40, 50, 60]));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(arrived).toHaveLength(3);

    cues.focus(0);
    const all = await cues.done;
    expect(arrived.slice(3)).toEqual([10, 20, 30]);
    expect(all).toEqual([1, 2, 3, 4, 5, 6].map(n => ({ start: n * 10, end: n * 10 + 2, text: `Line ${n}` })));
  });

  it('reads one block at a time, spaced out', async () => {
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS);
    serve(mkv.bytes);
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, { delayMs: 0, gapMs: 30 }));

    cues.focus(0);
    await cues.done;

    expect(requests.filter(r => isBlock(mkv, r.start))).toHaveLength(6);
    expect(maxOpen).toBe(1);
    for (let i = 1; i < requests.length; i++) expect(requests[i].at - requests[i - 1].at).toBeGreaterThanOrEqual(25);
  });

  it.each(['ASS', 'SSA'])('keeps indexed %s packets intact through zlib and uses block times', async codec => {
    const header = '[Script Info]\nPlayResX: 640';
    const track: TestTrack = { ...TEXT_1, codec: 'S_TEXT/' + codec, codecPrivate: header + '\n[Events]\nDialogue: ignored', encoding: 'zlib' };
    const text = '4,1,Default,,0,0,0,,{\\i1}Alpha, Bravo & Charlie';
    serve(buildMkv([VIDEO, track], [{ track: 2, time: 1250, duration: 500, text }]).bytes);
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));
    expect(cues.assHeader).toBe(header);
    cues.focus(0);
    await expect(cues.done).resolves.toEqual([{ start: 1.25, end: 1.75, text }]);
  });

  it('decodes a zlib-compressed track', async () => {
    const zlib: TestTrack = { number: 2, type: 17, codec: 'S_TEXT/UTF8', encoding: 'zlib' };
    serve(buildMkv([VIDEO, zlib], [{ track: 2, time: 1000, duration: 500, text: 'Line 1' }]).bytes);
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));

    cues.focus(0);

    await expect(cues.done).resolves.toEqual([{ start: 1, end: 1.5, text: 'Line 1' }]);
  });

  it('ends a cue with no duration at the next one, at most a few seconds on', async () => {
    serve(buildMkv([VIDEO, TEXT_1], [
      { track: 2, time: 1000, text: 'Line 1' },
      { track: 2, time: 2000, text: 'Line 2' },
      { track: 2, time: 30000, text: '{\\an8}Line 3' },
    ]).bytes);
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));

    cues.focus(0);

    expect(await cues.done).toEqual([
      { start: 1, end: 2, text: 'Line 1' },
      { start: 2, end: 7, text: 'Line 2' },
      { start: 30, end: 35, text: 'Line 3', settings: { line: 0, snapToLines: true } },
    ]);
  });

  it('keeps reading the redirected URL and retries a failed read through the original', async () => {
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS);
    const final = 'http://host/final/1.mkv';
    let failed = -1;
    serve(mkv.bytes, (url, start, end) => {
      if (url === final && isBlock(mkv, start) && failed < 0) {
        failed = start;
        return new Response('', { status: 403 });
      }
      if (url !== URL_1) return null;
      const res = new Response(mkv.bytes.slice(start, end + 1), { status: 206 });
      Object.defineProperty(res, 'url', { value: final });
      return res;
    });
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));

    cues.focus(0);

    await expect(cues.done).resolves.toHaveLength(6);
    expect(requests.slice(0, 3).map(r => r.url)).toEqual([URL_1, final, final]);
    expect(requests.filter(r => r.url === URL_1 && r.start > 0).map(r => r.start)).toEqual([failed]);
  });

  it('rides out a brief outage', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS);
    let failures = 0;
    serve(mkv.bytes, (_url, start) =>
      isBlock(mkv, start) && failures++ < 3 ? new Response('', { status: 500 }) : null);
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));

    cues.focus(0);
    await vi.advanceTimersByTimeAsync(10000);

    await expect(cues.done).resolves.toHaveLength(6);
    expect(warnings('event=vod.subtitle.embedded.failed')).toEqual([]);
  });

  it('backs off, pauses after repeated failures, and tries again on the next seek', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS);
    let down = true;
    serve(mkv.bytes, (_url, start) => isBlock(mkv, start) && down ? new Response('', { status: 500 }) : null);
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));
    const blockReads = () => requests.filter(r => isBlock(mkv, r.start)).length;

    const paused = vi.fn();
    cues.onPaused = paused;

    cues.focus(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(blockReads()).toBe(1);
    await vi.advanceTimersByTimeAsync(990);
    expect(blockReads()).toBe(1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(blockReads()).toBe(MAX_FAILURES);
    expect(warnings('event=vod.subtitle.embedded.failed')).toEqual([
      expect.stringContaining('reason=http_500 loaded=0 total=6'),
    ]);
    expect(paused).toHaveBeenCalledTimes(1);

    down = false;
    cues.focus(0);
    await vi.advanceTimersByTimeAsync(0);
    await expect(cues.done).resolves.toHaveLength(6);
  });

  it('cancels its read on stop, without retrying through the panel', async () => {
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS);
    const final = 'http://host/final/1.mkv';
    serve(mkv.bytes, (url, start, end, signal) => {
      if (isBlock(mkv, start)) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }
      const res = new Response(mkv.bytes.slice(start, end + 1), { status: 206 });
      Object.defineProperty(res, 'url', { value: url === URL_1 ? final : url });
      return res;
    });
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));

    cues.focus(0);
    await vi.waitFor(() => expect(open).toBe(1));
    cues.stop();

    await vi.waitFor(() => expect(open).toBe(0));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(requests.filter(r => isBlock(mkv, r.start))).toEqual([expect.objectContaining({ url: final })]);
  });

  it('does not read a block again when a seek lands while it is in flight', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS);
    serve(mkv.bytes, async (_url, start) => {
      if (isBlock(mkv, start)) await gate;
      return null;
    });
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));

    cues.focus(0);
    await vi.waitFor(() => expect(open).toBe(1));
    cues.focus(0);
    release();
    await cues.done;

    const blockStarts = requests.filter(r => isBlock(mkv, r.start)).map(r => r.start);
    expect(new Set(blockStarts).size).toBe(blockStarts.length);
  });

  it('skips the blocks playback passed before they were read, and reads on', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS);
    let first = true;
    serve(mkv.bytes, async (_url, start) => {
      if (isBlock(mkv, start) && first) {
        first = false;
        await gate;
      }
      return null;
    });
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));

    cues.focus(0);
    await vi.waitFor(() => expect(open).toBe(1));
    cues.advance(45);
    release();

    await vi.waitFor(() => expect(starts(cues)).toEqual([10, 40, 50, 60]));
  });

  it('drops a failed read a seek moved away from, instead of waiting on it', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const far: TestBlock[] = [10, 20, 400, 410].map(s => ({ track: 2, time: s * 1000, duration: 1000, text: `At ${s}` }));
    const mkv = buildMkv([VIDEO, TEXT_1], far);
    let first = true;
    serve(mkv.bytes, async (_url, start) => {
      if (!isBlock(mkv, start) || !first) return null;
      first = false;
      await gate;
      return new Response('', { status: 500 });
    });
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));

    cues.focus(400);
    await vi.waitFor(() => expect(open).toBe(1));
    cues.focus(0);
    release();

    await vi.waitFor(() => expect(starts(cues)).toEqual([10, 20]), { timeout: 3000 });
  });

  it('spaces a retry through the original URL like any other read', async () => {
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS);
    const final = 'http://host/final/1.mkv';
    serve(mkv.bytes, (url, start, end) => {
      if (url === final && isBlock(mkv, start)) return new Response('', { status: 403 });
      const res = new Response(mkv.bytes.slice(start, end + 1), { status: 206 });
      Object.defineProperty(res, 'url', { value: final });
      return res;
    });
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, { delayMs: 0, gapMs: 40 }));

    cues.focus(0);
    await vi.waitFor(() => expect(requests.filter(r => isBlock(mkv, r.start))).toHaveLength(2));

    const [failed, retry] = requests.filter(r => isBlock(mkv, r.start));
    expect([failed.url, retry.url]).toEqual([final, URL_1]);
    expect(retry.at - failed.at).toBeGreaterThanOrEqual(35);
    cues.stop();
  });

  it('keeps reading when the clock is set back', async () => {
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS);
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    serve(mkv.bytes, async (_url, start) => {
      if (isBlock(mkv, start) && first) {
        first = false;
        await gate;
      }
      return null;
    });
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, { delayMs: 0, gapMs: 100 }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await vi.advanceTimersByTimeAsync(200);
    const blockReads = () => requests.filter(r => isBlock(mkv, r.start)).length;

    cues.focus(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(blockReads()).toBe(1);
    // Set back while the first read is out, so the next one measures its gap on the new clock.
    vi.setSystemTime(Date.now() - 3600 * 1000);
    release();
    await vi.advanceTimersByTimeAsync(250);

    expect(blockReads()).toBeGreaterThanOrEqual(3);
    cues.stop();
  });

  it('stops reading while paused and resumes on focus', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const mkv = buildMkv([VIDEO, TEXT_1], BLOCKS);
    serve(mkv.bytes, async (_url, start) => {
      if (isBlock(mkv, start)) await gate;
      return null;
    });
    const cues = trackOf(await probeMkvSubtitles(URL_1, new AbortController().signal, FAST));

    cues.focus(0);
    await vi.waitFor(() => expect(open).toBe(1));
    cues.pause();
    release();
    await vi.waitFor(() => expect(cues.loaded).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(requests.filter(r => isBlock(mkv, r.start))).toHaveLength(1);

    cues.focus(0);
    await expect(cues.done).resolves.toHaveLength(6);
  });
});
