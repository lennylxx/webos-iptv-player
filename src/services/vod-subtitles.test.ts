import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchTextMock } = vi.hoisted(() => ({ fetchTextMock: vi.fn() }));
vi.mock('../utils/fetch-helper', () => ({ fetchText: fetchTextMock }));

import type { SidecarSubtitle } from '../types';
import { VodSubtitles, type ProgressiveCueSource } from './vod-subtitles';
import type { VttCue } from '../utils/webvtt';
import { ObservedSubtitles } from './observed-subtitles';
import { StreamingTranslation } from './streaming-translation';
import { Mp4TrackCues } from './mp4-embedded-subtitles';
import { RangeReader } from './indexed-subtitles';

class FakeVTTCue {
  line?: number;
  align?: string;

  constructor(
    public startTime: number,
    public endTime: number,
    public text: string,
  ) {}
}

function fakeTrack() {
  const cues: FakeVTTCue[] = [];
  return {
    kind: 'subtitles',
    mode: 'disabled' as TextTrackMode,
    cues,
    addCue: (cue: FakeVTTCue) => cues.push(cue),
    removeCue: (cue: FakeVTTCue) => {
      const index = cues.indexOf(cue);
      if (index >= 0) cues.splice(index, 1);
    },
  };
}

function sidecar(over: Partial<SidecarSubtitle> = {}): SidecarSubtitle {
  return {
    id: over.id ?? '1',
    name: over.name ?? 'Track 1',
    lang: over.lang ?? 'l1',
    url: over.url ?? 'http://host/a.srt',
    text: over.text,
  };
}

let subs: VodSubtitles;
let track: ReturnType<typeof fakeTrack>;
let addTextTrack: ReturnType<typeof vi.fn>;
let video: HTMLVideoElement;

beforeEach(() => {
  vi.stubGlobal('VTTCue', FakeVTTCue);
  fetchTextMock.mockReset();
  track = fakeTrack();
  addTextTrack = vi.fn(() => track);
  video = { addTextTrack } as unknown as HTMLVideoElement;
  subs = new VodSubtitles();
});

describe('VodSubtitles', () => {
  it('renders an SRT sidecar through addTextTrack', async () => {
    fetchTextMock.mockResolvedValue(
      '1\n00:00:01,000 --> 00:00:02,500\nHi\n',
    );
    subs.attach(video, [sidecar()]);

    await subs.show(0);

    expect(addTextTrack).toHaveBeenCalledWith('subtitles', 'Track 1', 'l1');
    expect(track.mode).toBe('showing');
    expect(track.cues).toEqual([
      { startTime: 1, endTime: 2.5, text: 'Hi' },
    ]);
    expect(subs.activeIndex).toBe(0);
    expect(subs.owns(track as unknown as TextTrack)).toBe(true);
  });

  it('uses in-memory text and preserves WebVTT cue settings', async () => {
    subs.attach(video, [sidecar({
      url: '',
      text: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000 line:80% align:center\nHi\n',
    })]);

    await subs.show(0);

    expect(fetchTextMock).not.toHaveBeenCalled();
    expect(track.cues[0]).toMatchObject({
      startTime: 1,
      endTime: 2,
      text: 'Hi',
      line: 80,
      align: 'center',
    });
  });

  it('caches parsed cues and reuses one TextTrack across selections', async () => {
    fetchTextMock
      .mockResolvedValueOnce('1\n00:00:01,000 --> 00:00:02,000\nAlpha\n')
      .mockResolvedValueOnce('1\n00:00:03,000 --> 00:00:04,000\nBravo\n');
    subs.attach(video, [
      sidecar(),
      sidecar({ id: '2', name: 'Track 2', url: 'http://host/b.srt' }),
    ]);

    await subs.show(0);
    await subs.show(1);
    await subs.show(0);

    expect(fetchTextMock).toHaveBeenCalledTimes(2);
    expect(addTextTrack).toHaveBeenCalledOnce();
    expect(track.cues.map(cue => cue.text)).toEqual(['Alpha']);
  });

  it('ignores a repeated selection while the same sidecar is active', async () => {
    let resolveFetch: (value: string) => void = () => {};
    fetchTextMock.mockReturnValue(new Promise<string>((resolve) => {
      resolveFetch = resolve;
    }));
    subs.attach(video, [sidecar()]);
    const first = subs.show(0);
    const repeated = subs.show(0);
    resolveFetch('1\n00:00:01,000 --> 00:00:02,000\nHi\n');

    await Promise.all([first, repeated]);

    expect(fetchTextMock).toHaveBeenCalledOnce();
    expect(track.cues).toHaveLength(1);
  });

  it('renders only the latest selection when an earlier load finishes last', async () => {
    let resolveFirst: (value: string) => void = () => {};
    fetchTextMock.mockImplementation((url: string) => {
      if (url.endsWith('a.srt')) {
        return new Promise<string>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(
        '1\n00:00:03,000 --> 00:00:04,000\nBravo\n',
      );
    });
    subs.attach(video, [
      sidecar(),
      sidecar({ id: '2', name: 'Track 2', url: 'http://host/b.srt' }),
    ]);
    const first = subs.show(0);

    await subs.show(1);
    resolveFirst('1\n00:00:01,000 --> 00:00:02,000\nAlpha\n');
    await first;

    expect(subs.activeIndex).toBe(1);
    expect(track.cues.map(cue => cue.text)).toEqual(['Bravo']);
  });

  it('re-renders cached cues after hide without fetching again', async () => {
    fetchTextMock.mockResolvedValue(
      '1\n00:00:01,000 --> 00:00:02,000\nHi\n',
    );
    subs.attach(video, [sidecar()]);

    await subs.show(0);
    subs.hide();
    await subs.show(0);

    expect(fetchTextMock).toHaveBeenCalledOnce();
    expect(addTextTrack).toHaveBeenCalledOnce();
    expect(track.mode).toBe('showing');
    expect(track.cues).toHaveLength(1);
  });

  it('hides the active renderer when asked to show an invalid index', async () => {
    subs.attach(video, [sidecar({
      url: '',
      text: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n',
    })]);
    await subs.show(0);

    await subs.show(99);

    expect(subs.activeIndex).toBe(-1);
    expect(track.mode).toBe('disabled');
    expect(track.cues).toEqual([]);
  });

  it('drops a load that finishes after a new item is attached', async () => {
    let resolveFetch: (value: string) => void = () => {};
    fetchTextMock.mockReturnValue(new Promise<string>((resolve) => {
      resolveFetch = resolve;
    }));
    subs.attach(video, [sidecar()]);
    const pending = subs.show(0);

    subs.attach(video, [sidecar({ id: '2', name: 'Track 2' })]);
    resolveFetch('1\n00:00:01,000 --> 00:00:02,000\nHi\n');
    await pending;

    expect(addTextTrack).not.toHaveBeenCalled();
    expect(subs.activeIndex).toBe(-1);
  });

  it('allows a failed load to be retried', async () => {
    fetchTextMock.mockRejectedValueOnce(new Error('net'));
    subs.attach(video, [sidecar()]);

    await subs.show(0);
    expect(subs.activeIndex).toBe(-1);

    fetchTextMock.mockResolvedValueOnce(
      '1\n00:00:01,000 --> 00:00:02,000\nHi\n',
    );
    await subs.show(0);

    expect(fetchTextMock).toHaveBeenCalledTimes(2);
    expect(track.cues).toHaveLength(1);
  });

  it('appends an online subtitle and returns its picker index', async () => {
    subs.attach(video, [sidecar()]);
    const index = subs.addOnline(video, sidecar({
      id: '2',
      name: 'Track 2',
      url: '',
      text: 'WEBVTT\n\n00:00:03.000 --> 00:00:04.000\nHi\n',
    }));

    await subs.show(index);

    expect(index).toBe(1);
    expect(track.cues[0]).toMatchObject({ startTime: 3, endTime: 4 });
  });

  it('applies an absolute offset to rendered and future cues', async () => {
    subs.attach(video, [sidecar({
      url: '',
      text: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n',
    })]);
    subs.setOffset(2);
    await subs.show(0);
    expect(track.cues[0]).toMatchObject({ startTime: 3, endTime: 4 });

    subs.setOffset(0.5);
    expect(track.cues[0]).toMatchObject({ startTime: 1.5, endTime: 2.5 });
  });

  it('hides and clears the reusable renderer', async () => {
    subs.attach(video, [sidecar({
      url: '',
      text: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n',
    })]);
    await subs.show(0);

    subs.hide();
    expect(subs.activeIndex).toBe(-1);
    expect(track.mode).toBe('disabled');
    expect(track.cues).toEqual([]);

    subs.clear();
    await subs.show(0);
    expect(addTextTrack).toHaveBeenCalledOnce();
  });

  it('shows a translation from copied cues and updates its text live', async () => {
    subs.attach(video, [sidecar({
      url: '',
      text: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nAlpha\n\n00:00:03.000 --> 00:00:04.000\nBravo\n',
    })]);
    const index = subs.addTranslation(0, 'Track 1 · l2', 'l2');
    expect(subs.translationOf(0, 'l2')).toBe(index);
    expect(subs.sourceOf(index)).toBe(0);
    expect(subs.sourceOf(0)).toBe(-1);

    subs.setCueTexts(index, [0], ['Early']);
    await subs.show(index);
    expect(track.cues.map(cue => cue.text)).toEqual(['Alpha', 'Bravo']);

    subs.setCueTexts(index, [1], ['Charlie']);
    expect(track.cues.map(cue => cue.text)).toEqual(['Alpha', 'Charlie']);
    expect((await subs.cuesOf(0)).map(cue => cue.text)).toEqual(['Alpha', 'Bravo']);

    // A text set while another subtitle shows is kept for the next show.
    await subs.show(0);
    subs.setCueTexts(index, [0], ['Delta']);
    expect(track.cues.map(cue => cue.text)).toEqual(['Alpha', 'Bravo']);
    await subs.show(index);
    expect(track.cues.map(cue => cue.text)).toEqual(['Delta', 'Charlie']);
  });

  it('redraws the track once its cues change, so a paused video shows them', async () => {
    const log: string[] = [];
    let mode: TextTrackMode = 'disabled';
    Object.defineProperty(track, 'mode', {
      get: () => mode,
      set: (value: TextTrackMode) => { mode = value; log.push(value); },
    });
    const addCue = track.addCue;
    track.addCue = (cue: FakeVTTCue) => { log.push(`add ${cue.text}`); return addCue(cue); };
    subs.attach(video, [sidecar({
      url: '',
      text: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nAlpha\n\n00:00:03.000 --> 00:00:04.000\nBravo\n',
    })]);
    const index = subs.addTranslation(0, 'Track 1 · l2', 'l2');
    await subs.show(0);
    log.length = 0;

    await subs.show(index);
    expect(log.slice(-4)).toEqual(['add Alpha', 'add Bravo', 'hidden', 'showing']);

    (video as { currentTime: number }).currentTime = 3.5;
    log.length = 0;
    subs.setCueTexts(index, [0], ['Charlie']);
    expect(log).toEqual([]);
    subs.setCueTexts(index, [1], ['Delta']);
    expect(log).toEqual(['hidden', 'showing']);
    expect(mode).toBe('showing');
  });

  describe('progressive sources', () => {
    function fakeSource() {
      const listeners = new Set<(added: VttCue[]) => void>();
      let settle: (cues: VttCue[]) => void = () => {};
      let fail: (error: Error) => void = () => {};
      const source = {
        loaded: [] as VttCue[],
        done: new Promise<VttCue[]>((resolve, reject) => { settle = resolve; fail = reject; }),
        subscribe: vi.fn((listener: (added: VttCue[]) => void) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        }),
        focus: vi.fn<(time: number) => void>(),
        advance: vi.fn<(time: number) => void>(),
        pause: vi.fn<() => void>(),
      };
      source.done.catch(() => {});
      return {
        source: source as ProgressiveCueSource & typeof source,
        emit: (cue: VttCue) => {
          source.loaded.push(cue);
          listeners.forEach(listener => listener([cue]));
        },
        settle: (cues: VttCue[]) => settle(cues),
        fail: (error: Error) => fail(error),
        listeners,
      };
    }

    let seeking: (() => void) | null;
    let timeupdate: (() => void) | null;

    it('renders both MKV WebVTT layouts and drops incomplete packets from the proxy', () => {
      const common = { language: 'l1', name: '', isDefault: false, isForced: false };
      const observed = new ObservedSubtitles([
        { ...common, number: 2, webVtt: 'matroska' },
        { ...common, number: 3, webVtt: 'webm' },
      ]);
      observed.append([
        { track: 2, offset: 1, start: 1, end: 2, text: '<i>Line 1</i>' },
        { track: 3, offset: 2, start: 1, end: 2, text: 'id\nline:20%\n<b>Line 2</b>' },
        { track: 3, offset: 3, start: 2, end: 3, text: 'id\nline:10%' },
      ]);
      expect(observed.tracks[0].loaded).toMatchObject([{ text: '<i>Line 1</i>' }]);
      expect(observed.tracks[1].loaded).toMatchObject([
        { text: '<b>Line 2</b>', settings: { line: 20, snapToLines: false } },
      ]);
    });

    it('clips fallback times even when the next observed cue arrives later or out of order', async () => {
      const observed = new ObservedSubtitles([{ number: 2, language: 'l1', name: '', isDefault: false, isForced: false }]);
      subs.attach(video, []);
      subs.addProgressive(video, sidecar(), observed.tracks[0]);
      await subs.show(0);
      const first = { track: 2, offset: 10, start: 1, end: 6, text: 'first', fallback: true };
      observed.append([first]);
      const original = track.cues[0];
      expect(track.cues[0].endTime).toBe(6);
      observed.append([{ ...first, offset: 30, start: 3, end: 8, text: 'third' }]);
      observed.append([{ ...first, offset: 20, start: 2, end: 7, text: 'second' }]);
      expect(track.cues.map(c => c.endTime)).toEqual([2, 8, 3]);
      expect(track.cues[0]).toBe(original);
    });

    it('reports unsupported positioning once while still adding the cues', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        vi.stubGlobal('VTTCue', class extends FakeVTTCue {
          constructor(start: number, end: number, text: string) {
            super(start, end, text);
            Object.defineProperty(this, 'line', { set() { throw new Error('private-error'); } });
          }
        });
        const observed = new ObservedSubtitles([{
          number: 1, language: '', name: '', isDefault: false, isForced: false, mp4Codec: 'wvtt',
        }]);
        subs.attach(video, []);
        await subs.show(subs.addProgressive(video, sidecar(), observed.tracks[0]));
        for (let offset = 0; offset < 3; offset++) {
          observed.append([{ track: 1, offset, start: 42, end: 43, text: 'private-text', sttg: 'line:10%' }]);
        }
        expect(track.cues).toHaveLength(3);
        expect(warn.mock.calls.map(args => args.join(' '))).toEqual([
          expect.stringContaining('renderer=blink outcome=degraded reason=position'),
        ]);
      } finally {
        warn.mockRestore();
      }
    });

    it('reports native cue rejection once per selection without including the rejected text', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const observed = new ObservedSubtitles([{ number: 1, language: '', name: '', isDefault: false, isForced: false }]);
        vi.spyOn(track, 'addCue').mockImplementation(() => { throw new Error('private-error'); });
        subs.attach(video, []);
        await subs.show(subs.addProgressive(video, sidecar(), observed.tracks[0]));
        for (let offset = 0; offset < 3; offset++) {
          observed.append([{ track: 1, offset, start: 42, end: 43, text: 'private-text' }]);
        }
        const events = warn.mock.calls.map(args => args.join(' ')).filter(s => s.includes('event=vod.subtitle.render'));
        expect(events).toEqual([expect.stringContaining('outcome=failed reason=add_cue')]);
        expect(events[0]).not.toContain('private');
      } finally {
        warn.mockRestore();
      }
    });

    it('creates one native cue per line across repeated evictions, time corrections and seeks', async () => {
      const observed = new ObservedSubtitles([{ number: 1, name: '', language: 'l1', isDefault: false, isForced: false }]);
      let created = 0;
      vi.stubGlobal('VTTCue', class extends FakeVTTCue {
        constructor(start: number, end: number, text: string) {
          super(start, end, text);
          created++;
        }
      });
      subs.attach(video, []);
      subs.addProgressive(video, sidecar(), observed.tracks[0]);
      await subs.show(0);
      subs.setOffset(1);
      for (let i = 0; i < 2048; i++) {
        const cue = { track: 1, offset: i, start: i, end: i + 5, fallback: true, text: 'Line ' + i };
        observed.append([cue, cue]);
        if (i % 128 === 0) seeking?.();
      }
      expect(created).toBe(2048);
      expect(track.cues).toHaveLength(512);
      expect(observed.tracks[0].loaded).toHaveLength(512);
      expect(track.cues[0]).toMatchObject({ startTime: 1537, endTime: 1538, text: 'Line 1536' });
      expect(track.cues[511].text).toBe('Line 2047');
    });

    it('shares the text budget across tracks even when the picker is closed', () => {
      const observed = new ObservedSubtitles([1, 2].map(number => ({
        number, language: 'l1', name: '', isDefault: false, isForced: false,
      })));
      const text = 'a'.repeat(1024);
      for (let i = 0; i < 512; i++) {
        observed.append([{ track: 1 + i % 2, offset: i, start: i, end: i + 1, text }]);
      }
      expect(observed.tracks.map(t => t.loaded.length)).toEqual([64, 64]);
      expect(observed.tracks.map(t => t.loaded[0].offset)).toEqual([384, 385]);
    });

    it('replays bounded inspected text on late selection, switching and synced seeks', async () => {
      const observed = new ObservedSubtitles([1, 2].map(number => ({
        number, language: 'l1', name: '', isDefault: false, isForced: false,
      })));
      const cue = { track: 1, offset: 10, start: 40, end: 44, text: '<x>&' };
      observed.append([cue, cue, { ...cue, track: 2, text: 'Line 2' }]);
      subs.attach(video, []);
      observed.tracks.forEach(source => subs.addProgressive(video, sidecar(), source));
      await subs.show(0);
      subs.setOffset(1);
      seeking?.();
      expect(track.cues).toMatchObject([{ startTime: 41, endTime: 45, text: '&lt;x&gt;&amp;' }]);
      await subs.show(1);
      expect(track.cues).toMatchObject([{ text: 'Line 2' }]);
      subs.hide();
      observed.append(Array.from({ length: 600 }, (_, i) => ({ ...cue, offset: i + 20 })));
      await subs.show(1);
      expect(track.cues).toHaveLength(0);
      await expect(subs.cuesOf(1)).rejects.toThrow('No complete subtitle index');
    });

    beforeEach(() => {
      seeking = null;
      timeupdate = null;
      video = {
        addTextTrack,
        currentTime: 42,
        addEventListener: vi.fn((type: string, fn: () => void) => {
          if (type === 'seeking') seeking = fn;
          if (type === 'timeupdate') timeupdate = fn;
        }),
        removeEventListener: vi.fn((type: string) => {
          if (type === 'seeking') seeking = null;
          if (type === 'timeupdate') timeupdate = null;
        }),
      } as unknown as HTMLVideoElement;
    });

    it.each([false, true])('removes a corrected ASS event outside the window before a short seek (translation=%s)', async translated => {
      vi.useFakeTimers();
      try {
        const renderer = { showEmbedded: vi.fn<(script: string) => Promise<void>>(), hide: vi.fn() };
        subs = new VodSubtitles(renderer);
        const observed = new ObservedSubtitles([{
          number: 2, language: 'l1', name: '', isDefault: false, isForced: false, assHeader: '[Script Info]',
        }]);
        const original = observed.tracks[0];
        const source = translated ? new StreamingTranslation(original, 'l2', () => true, vi.fn()) : original;
        video.currentTime = 15;
        subs.attach(video, []);
        await subs.show(subs.addProgressive(video, sidecar(), source));
        observed.append([{ track: 2, offset: 1, start: 9, end: 14, fallback: true, text: '1,0,Default,,0,0,0,,Alpha' }]);
        vi.runAllTimers();
        expect(renderer.showEmbedded).toHaveBeenCalledOnce();
        observed.append([{ track: 2, offset: 2, start: 9.5, end: 10, text: '2,0,Default,,0,0,0,,Bravo' }]);
        video.currentTime = 10.5;
        seeking?.();
        vi.runAllTimers();
        expect(renderer.hide).toHaveBeenCalledOnce();
        expect(renderer.showEmbedded).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it('coalesces ASS packets, rebuilds the window on seek and cancels pending redraws on Off', async () => {
      vi.useFakeTimers();
      try {
        const renderer = { showEmbedded: vi.fn<(script: string) => Promise<void>>(), hide: vi.fn() };
        subs = new VodSubtitles(renderer);
        const observed = new ObservedSubtitles([{
          number: 2, language: 'l1', name: '', isDefault: false, isForced: false, assHeader: '[Script Info]',
        }]);
        subs.attach(video, []);
        await subs.show(subs.addProgressive(video, sidecar(), observed.tracks[0]));
        const append = (order: number, start: number, text: string) => observed.append([{
          track: 2, offset: order, start, end: start + 5, text: `${order},0,Default,,0,0,0,,${text}`,
        }]);
        append(2, 42, 'Bravo');
        append(1, 42, 'Alpha');
        append(3, 600, 'Charlie');
        vi.runAllTimers();
        expect(renderer.showEmbedded).toHaveBeenCalledOnce();
        const first = renderer.showEmbedded.mock.calls[0][0];
        expect(first).toMatch(/Alpha\nDialogue: .*Bravo/);
        expect(first).not.toContain('Charlie');
        video.currentTime = 600;
        seeking?.();
        vi.runAllTimers();
        expect(renderer.showEmbedded.mock.calls[1][0]).toContain('0:10:00.00,0:10:05.00,Default,,0,0,0,,Charlie');
        append(4, 601, 'Delta');
        subs.hide();
        vi.runAllTimers();
        expect(renderer.hide).toHaveBeenCalledOnce();
        expect(renderer.showEmbedded).toHaveBeenCalledTimes(2);
        expect(addTextTrack).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('loads a newly visible MP4 sample when sync changes while paused, without a timeupdate', async () => {
      const reader = new RangeReader('http://host/a.mp4');
      const read = vi.spyOn(reader, 'read').mockResolvedValue(new Uint8Array([0, 1, 65]));
      const source = new Mp4TrackCues(reader, {
        number: 7, language: '', name: '', mp4Codec: 'tx3g', isDefault: false, isForced: false,
      }, [{ time: 80, duration: 5, offset: 100, size: 3 }]);
      video.currentTime = 100;
      Object.defineProperty(video, 'paused', { value: true });
      subs.attach(video, []);
      await subs.show(subs.addProgressive(video, sidecar(), source));
      expect(read).not.toHaveBeenCalled();
      subs.setOffset(20);
      await vi.waitFor(() => expect(track.cues[0]).toMatchObject({ startTime: 100, endTime: 105, text: 'A' }));
      expect(read).toHaveBeenCalledOnce();
      subs.hide();
    });

    it('shows cues as they arrive, from the playback position', async () => {
      const fake = fakeSource();
      fake.source.loaded.push({ start: 40, end: 41, text: 'Alpha' });
      subs.attach(video, []);
      const index = subs.addProgressive(video, sidecar({ url: '' }), fake.source);

      await subs.show(index);
      fake.emit({ start: 43, end: 44, text: 'Bravo' });

      expect(fake.source.focus).toHaveBeenCalledWith(42);
      expect(track.mode).toBe('showing');
      expect(track.cues.map(cue => cue.text)).toEqual(['Alpha', 'Bravo']);
      expect(subs.activeIndex).toBe(index);
    });

    it('loads from where a seek lands', async () => {
      const fake = fakeSource();
      subs.attach(video, []);
      await subs.show(subs.addProgressive(video, sidecar({ url: '' }), fake.source));

      (video as { currentTime: number }).currentTime = 600;
      seeking?.();

      expect(fake.source.focus).toHaveBeenLastCalledWith(600);
    });

    it('moves the window along with playback, on the cue clock', async () => {
      const fake = fakeSource();
      subs.attach(video, []);
      subs.setOffset(20);
      await subs.show(subs.addProgressive(video, sidecar({ url: '' }), fake.source));
      expect(fake.source.focus).toHaveBeenCalledWith(22);

      (video as { currentTime: number }).currentTime = 100;
      timeupdate?.();

      expect(fake.source.advance).toHaveBeenLastCalledWith(80);
    });

    it('pauses the source when another subtitle shows or on clear', async () => {
      const fake = fakeSource();
      subs.attach(video, []);
      await subs.show(subs.addProgressive(video, sidecar({ url: '' }), fake.source));

      subs.hide();
      expect(fake.source.pause).toHaveBeenCalledTimes(1);
      expect(fake.listeners.size).toBe(0);
      expect(timeupdate).toBeNull();
      expect(track.mode).toBe('disabled');

      subs.clear();
      expect(fake.source.pause).toHaveBeenCalledTimes(2);
    });

    it('keeps the cues it has when the source fails', async () => {
      const fake = fakeSource();
      subs.attach(video, []);
      const index = subs.addProgressive(video, sidecar({ url: '' }), fake.source);
      await subs.show(index);
      fake.emit({ start: 43, end: 44, text: 'Bravo' });

      fake.fail(new Error('Load failed'));
      await expect(subs.cuesOf(index)).rejects.toThrow('Load failed');

      expect(track.cues.map(cue => cue.text)).toEqual(['Bravo']);
      expect(subs.activeIndex).toBe(index);
    });
  });
});
