// @vitest-environment jsdom
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { DashSubtitles, cueMediaTime, pickWebVttSubtitle } from './dash-subtitles';
import { LegacyAbortController } from '../test/legacy-fetch';
import { faultFetch } from '../test/fault-fetch';
import type { Fault } from '../test/fault-plan';
import { CONFIG } from '../config';

describe('DashSubtitles helpers', () => {
  it('maps segment-local cues onto the DASH media timeline', () => {
    const segment = { url: 'http://host/a.vtt', start: 20, duration: 4 };
    expect(cueMediaTime(segment, 1.5, 0)).toBe(21.5);
    expect(cueMediaTime(segment, 22, 0)).toBe(22);
  });

  it('keeps single-file WebVTT cue times unchanged', () => {
    const segment = { url: 'http://host/a.vtt', start: 0, duration: 0 };
    expect(cueMediaTime(segment, 12.5, 0)).toBe(12.5);
  });

  it('keeps the time of a line that began in an earlier segment', () => {
    const segment = { url: 'http://host/a.vtt', start: 24, duration: 4 };
    expect(cueMediaTime(segment, 22, 0, 25)).toBe(22);
    expect(cueMediaTime(segment, 22, 0, 24)).toBe(22);
    expect(cueMediaTime(segment, 22, 0, 23.5)).toBe(22);
    expect(cueMediaTime(segment, 15, 0, 40)).toBe(15);
  });

  it('places a segment-relative line near the start of the media', () => {
    const segment = { url: 'http://host/a.vtt', start: 4, duration: 4 };
    expect(cueMediaTime(segment, 2, 0, 4)).toBe(6);
    expect(cueMediaTime(segment, 2.5, 0, 5)).toBe(6.5);
    expect(cueMediaTime(segment, 21, 20, 23)).toBe(5);
    expect(cueMediaTime({ ...segment, start: 12 }, 10.5, 10, 12.5)).toBe(12.5);
    expect(cueMediaTime({ ...segment, start: 24 }, 5, 0, 6)).toBe(29);
  });

  it('picks the requested WebVTT rendition and excludes native subtitles', () => {
    const subtitles = [
      {
        name: 'Track 1',
        lang: 'l1',
        isDefault: false,
        isForced: false,
        dash: { kind: 'native' as const },
      },
      {
        name: 'Track 2',
        lang: 'l2',
        isDefault: false,
        isForced: false,
        dash: { kind: 'webvtt' as const, url: 'http://host/a.vtt' },
      },
    ];
    expect(pickWebVttSubtitle(subtitles, { lang: 'l2' })?.name).toBe('Track 2');
    expect(pickWebVttSubtitle(subtitles, { lang: 'l1' })?.name).toBe('Track 2');
  });

  it('fetches a selected segment and adds its cues on the DASH timeline', async () => {
    vi.useFakeTimers();
    const manifest = `<?xml version="1.0"?><MPD
      xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
      <Period><AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <SegmentTemplate media="sub-$Time$.vtt" timescale="1">
          <SegmentTimeline><S t="20" d="4"/></SegmentTimeline>
        </SegmentTemplate>
        <Representation id="s1"/>
      </AdaptationSet></Period></MPD>`;
    const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nAlpha\n';
    const fetchMock = vi.fn(faultFetch(url => ({ body: url.endsWith('.mpd') ? manifest : vtt })));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('VTTCue', class {
      startTime: number;
      endTime: number;
      text: string;
      constructor(start: number, end: number, text: string) {
        this.startTime = start;
        this.endTime = end;
        this.text = text;
      }
    });
    const cues: Array<{ startTime: number; endTime: number; text: string }> = [];
    const track = {
      mode: 'disabled',
      cues,
      addCue: (cue: { startTime: number; endTime: number; text: string }) => cues.push(cue),
      removeCue: (cue: { startTime: number }) => {
        const index = cues.indexOf(cue as typeof cues[number]);
        if (index >= 0) cues.splice(index, 1);
      },
    };
    const video = {
      currentTime: 20,
      seekable: { length: 1, start: () => 20, end: () => 24 },
      addTextTrack: () => track,
    } as unknown as HTMLVideoElement;
    const service = new DashSubtitles();

    await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

    expect(fetchMock).toHaveBeenCalledWith('http://host/sub-20.vtt', expect.anything());
    expect(cues).toEqual([{ startTime: 21, endTime: 22, text: 'Alpha' }]);
    expect(track.mode).toBe('showing');
    service.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('starts anyway when a subtitle segment stalls after its headers on webOS 4', async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
    const manifest = `<?xml version="1.0"?><MPD
      xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
      <Period><AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <SegmentTemplate media="sub-$Time$.vtt" timescale="1">
          <SegmentTimeline><S t="20" d="4"/></SegmentTimeline>
        </SegmentTemplate>
        <Representation id="s1"/>
      </AdaptationSet></Period></MPD>`;
    vi.stubGlobal('AbortController', LegacyAbortController);
    vi.stubGlobal('fetch', faultFetch(url =>
      url.endsWith('.mpd') ? { body: manifest } : { body: 'WEBVTT\n\n00:00:01.000', stallAfterBytes: 7 }));
    vi.stubGlobal('VTTCue', class {
      constructor(public startTime: number, public endTime: number, public text: string) {}
    });
    const track = { mode: 'disabled', cues: [], addCue: () => undefined, removeCue: () => undefined };
    const video = {
      currentTime: 20,
      seekable: { length: 1, start: () => 20, end: () => 24 },
      addTextTrack: () => track,
    } as unknown as HTMLVideoElement;
    const service = new DashSubtitles();

    let started = false;
    void service.start(video, 'http://host/stream.mpd', { lang: 'l1' }).then(() => { started = true; });
    await vi.advanceTimersByTimeAsync(CONFIG.PLAYER.SUBTITLE_FETCH_TIMEOUT);

    expect(started).toBe(true);
    service.stop();
  });

  it('polls a live manifest and adds cues from segments that appear later', async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
    const mpd = (timeline: string) => `<?xml version="1.0"?><MPD
      xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic">
      <Period><AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <SegmentTemplate media="sub-$Time$.vtt" timescale="1">
          <SegmentTimeline>${timeline}</SegmentTimeline>
        </SegmentTemplate>
        <Representation id="s1"/>
      </AdaptationSet></Period></MPD>`;
    let manifest = mpd('<S t="20" d="4"/>');
    let edge = 24;
    const vtt: Record<string, string> = {
      'http://host/sub-20.vtt': 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nAlpha\n',
      'http://host/sub-24.vtt': 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nBravo\n',
    };
    vi.stubGlobal('fetch', vi.fn(faultFetch(url => ({ body: url.endsWith('.mpd') ? manifest : vtt[url] }))));
    vi.stubGlobal('VTTCue', class {
      constructor(public startTime: number, public endTime: number, public text: string) {}
    });
    const cues: Array<{ startTime: number; endTime: number; text: string }> = [];
    const track = {
      mode: 'disabled',
      cues,
      addCue: (cue: typeof cues[number]) => cues.push(cue),
      removeCue: (cue: typeof cues[number]) => { cues.splice(cues.indexOf(cue), 1); },
    };
    const video = {
      currentTime: 20,
      seekable: { length: 1, start: () => 20, end: () => edge },
      addTextTrack: () => track,
    } as unknown as HTMLVideoElement;
    const service = new DashSubtitles();

    await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });
    expect(cues.map(cue => cue.text)).toEqual(['Alpha']);

    manifest = mpd('<S t="20" d="4"/><S t="24" d="4"/>');
    edge = 28;
    await vi.advanceTimersByTimeAsync(2000);

    expect(cues.map(cue => [cue.text, cue.startTime])).toEqual([['Alpha', 21], ['Bravo', 25]]);
    service.stop();
  });

  it("times segments on another pipeline's clock, waiting for its first position", async () => {
    vi.useFakeTimers();
    const manifest = `<?xml version="1.0"?><MPD
      xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic">
      <Period><AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <SegmentTemplate media="sub-$Time$.vtt" timescale="1">
          <SegmentTimeline><S t="20" d="4"/></SegmentTimeline>
        </SegmentTemplate>
        <Representation id="s1"/>
      </AdaptationSet></Period></MPD>`;
    const fetchMock = vi.fn(faultFetch(url => ({ body: url.endsWith('.mpd')
        ? manifest
        : 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nAlpha\n' })));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('VTTCue', class {
      constructor(
        public startTime: number,
        public endTime: number,
        public text: string,
      ) {}
    });
    const tracks: Array<{ mode: string; cues: TextTrackCue[] }> = [];
    // The placeholder element loops its own short clip.
    const video = {
      currentTime: 0.5,
      seekable: { length: 1, start: () => 0, end: () => 2 },
      addTextTrack: () => {
        const cues: TextTrackCue[] = [];
        const track = {
          mode: 'disabled',
          cues,
          addCue: (cue: TextTrackCue) => cues.push(cue),
          removeCue: (cue: TextTrackCue) => {
            const index = cues.indexOf(cue);
            if (index >= 0) cues.splice(index, 1);
          },
        };
        tracks.push(track);
        return track;
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLVideoElement;
    let now = NaN;
    const service = new DashSubtitles();

    await service.start(video, 'http://host/stream.mpd', { lang: 'l1' }, () => now);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('.vtt'))).toEqual([]);

    now = 21;
    await (service as unknown as {
      refresh(url: string, want: { lang: string }, gen: number): Promise<void>;
    }).refresh('http://host/stream.mpd', { lang: 'l1' },
      (service as unknown as { gen: number }).gen);

    expect(fetchMock).toHaveBeenCalledWith('http://host/sub-20.vtt', expect.anything());
    expect(tracks[0].cues).toEqual([expect.objectContaining({ startTime: 21, endTime: 22, text: 'Alpha' })]);
    service.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('skips a rendition the menu dropped when it reuses a read MPD', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2020-01-01T00:01:00Z'));
    const manifest = `<?xml version="1.0"?><MPD
      xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic"
      availabilityStartTime="2020-01-01T00:00:00Z">
      <Period start="PT0S">
        <AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
          <SegmentTemplate media="dropped-$Time$.vtt" timescale="1">
            <SegmentTimeline><S t="0" d="4" r="20"/></SegmentTimeline>
          </SegmentTemplate>
          <Representation id="s1"/>
        </AdaptationSet>
        <AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
          <SegmentTemplate media="kept-$Number$.vtt" timescale="1" duration="4"/>
          <Representation id="s2"/>
        </AdaptationSet>
      </Period></MPD>`;
    const fetchMock = vi.fn(faultFetch(() => ({ body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nAlpha\n' })));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('VTTCue', class {
      constructor(
        public startTime: number,
        public endTime: number,
        public text: string,
      ) {}
    });
    const video = {
      currentTime: 0,
      addTextTrack: () => ({
        mode: 'disabled',
        cues: [],
        addCue: () => {},
        removeCue: () => {},
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLVideoElement;
    const service = new DashSubtitles();

    await service.start(video, 'http://host/stream.mpd', { lang: 'l1' }, () => 60, manifest);

    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every(url => url.includes('/kept-'))).toBe(true);
    service.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('requests SegmentList mediaRange entries with a Range header', async () => {
    vi.useFakeTimers();
    const manifest = `<?xml version="1.0"?><MPD
      xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
      <Period><AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <SegmentList timescale="1" duration="4">
          <SegmentURL media="subs.vtt" mediaRange="100-199"/>
        </SegmentList>
        <Representation id="s1"/>
      </AdaptationSet></Period></MPD>`;
    const fetchMock = vi.fn(faultFetch(url => ({ body: url.endsWith('.mpd')
        ? manifest
        : 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nAlpha\n' })));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('VTTCue', class {
      constructor(
        public startTime: number,
        public endTime: number,
        public text: string,
      ) {}
    });
    const cues: TextTrackCue[] = [];
    const track = {
      mode: 'disabled',
      cues,
      addCue: (cue: TextTrackCue) => cues.push(cue),
      removeCue: (cue: TextTrackCue) => {
        const index = cues.indexOf(cue);
        if (index >= 0) cues.splice(index, 1);
      },
    };
    const video = {
      currentTime: 0,
      seekable: { length: 1, start: () => 0, end: () => 4 },
      addTextTrack: () => track,
    } as unknown as HTMLVideoElement;
    const service = new DashSubtitles();

    await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

    expect(fetchMock).toHaveBeenCalledWith('http://host/subs.vtt', expect.objectContaining({
      headers: { Range: 'bytes=100-199' },
    }));
    service.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps dedupe keys bounded as playback moves on', async () => {
    vi.useFakeTimers();
    let segmentTime = 20;
    const manifest = () => `<?xml version="1.0"?><MPD
      xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic">
      <Period><AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <SegmentTemplate media="sub-$Time$.vtt" timescale="1">
          <SegmentTimeline><S t="${String(segmentTime)}" d="4"/></SegmentTimeline>
        </SegmentTemplate>
        <Representation id="s1"/>
      </AdaptationSet></Period></MPD>`;
    vi.stubGlobal('fetch', vi.fn(faultFetch(url => ({ body: url.endsWith('.mpd')
        ? manifest()
        : 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nAlpha\n' }))));
    vi.stubGlobal('VTTCue', class {
      constructor(
        public startTime: number,
        public endTime: number,
        public text: string,
      ) {}
    });
    const cues: TextTrackCue[] = [];
    const track = {
      mode: 'disabled',
      cues,
      addCue: (cue: TextTrackCue) => cues.push(cue),
      removeCue: (cue: TextTrackCue) => {
        const index = cues.indexOf(cue);
        if (index >= 0) cues.splice(index, 1);
      },
    };
    const video = {
      currentTime: 20,
      seekable: { length: 1, start: () => segmentTime, end: () => segmentTime + 4 },
      addTextTrack: () => track,
    } as unknown as HTMLVideoElement;
    const service = new DashSubtitles();

    await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });
    segmentTime = 60;
    video.currentTime = 60;
    await (service as unknown as {
      refresh(url: string, want: { lang: string }, gen: number): Promise<void>;
      gen: number;
    }).refresh('http://host/stream.mpd', { lang: 'l1' },
      (service as unknown as { gen: number }).gen);

    expect(Array.from((service as unknown as { seen: Map<string, unknown> }).seen.keys()))
      .toEqual(['http://host/sub-60.vtt']);
    service.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});

describe('DashSubtitles over a failing server', () => {
  const MPD = `<?xml version="1.0"?><MPD
    xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
    <Period><AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
      <SegmentTemplate media="sub-$Time$.vtt" timescale="1">
        <SegmentTimeline><S t="20" d="4"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="s1"/>
    </AdaptationSet></Period></MPD>`;
  const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nAlpha\n';
  const SEGMENT = 'http://host/sub-20.vtt';

  function harness() {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
    vi.stubGlobal('VTTCue', class {
      constructor(public startTime: number, public endTime: number, public text: string) {}
    });
    const cues: VTTCue[] = [];
    const display: VTTCue[] = [];
    const track = (items: VTTCue[]) => ({
      mode: 'disabled',
      cues: items,
      addCue: (cue: VTTCue) => items.push(cue),
      removeCue: (cue: VTTCue) => { items.splice(items.indexOf(cue), 1); },
    });
    const tracks = [track(cues), track(display)];
    const video = {
      currentTime: 20,
      seekable: { length: 1, start: () => 20, end: () => 24 },
      addTextTrack: () => tracks.shift(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLVideoElement;
    return { cues, display, video, service: new DashSubtitles() };
  }

  it.each<[string, Fault]>([
    ['a missing manifest', { status: 404 }],
    ['an unreachable manifest', { networkError: true }],
  ])('stays off for %s', async (_name, fault) => {
    const { cues, video, service } = harness();
    vi.stubGlobal('fetch', faultFetch({ 'http://host/stream.mpd': fault }));

    await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

    expect(service.active).toBe(false);
    expect(cues).toEqual([]);
  });

  it.each<[string, Fault]>([
    ['a segment cut off partway', { body: VTT, resetAfterBytes: 5 }],
    ['a refused segment', { status: 404 }],
  ])('loads %s again on the next poll', async (_name, first) => {
    const { cues, video, service } = harness();
    const onUnavailable = vi.fn();
    vi.stubGlobal('fetch', faultFetch({ 'http://host/stream.mpd': { body: MPD }, [SEGMENT]: [first, { body: VTT }] }));

    await service.start(video, 'http://host/stream.mpd', { lang: 'l1' }, undefined, undefined, onUnavailable);
    expect(cues).toEqual([]);
    await vi.advanceTimersByTimeAsync(2100);

    expect(cues.map(cue => cue.text)).toEqual(['Alpha']);
    expect(onUnavailable).not.toHaveBeenCalled();
    service.stop();
  });

  it.each([403, 404, 410])('loads the segments after one the server answers %i for', async (status) => {
    const { cues, video, service } = harness();
    vi.stubGlobal('fetch', faultFetch({
      'http://host/stream.mpd': { body: MPD.replace('d="4"', 'd="4" r="2"') },
      [SEGMENT]: { body: VTT },
      'http://host/sub-24.vtt': { status },
      'http://host/sub-28.vtt': { body: VTT.replace('Alpha', 'Bravo') },
    }));

    await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

    expect(cues.map(cue => cue.text)).toEqual(['Alpha', 'Bravo']);
    service.stop();
  });

  it.each([
    ['ends a poll at the third segment the server lacks', 20, 404, [24, 32, 40, 44], [20, 24, 28, 32, 36, 40]],
    ['does not count the ones that have played', 32, 404, [28, 32, 36, 44], [28, 32, 36, 40, 44]],
    ['ends a poll at a server error', 20, 503, [24], [20, 24]],
  ])('%s', async (_name, currentTime, status, failing, requested) => {
    const { video, service } = harness();
    Object.assign(video, { currentTime, seekable: { length: 1, start: () => 0, end: () => 100 } });
    const segment = (time: number) => `http://host/sub-${String(time)}.vtt`;
    const fetch = faultFetch(url => failing.map(segment).indexOf(url) >= 0 ? { status }
      : { body: url.endsWith('.mpd') ? MPD.replace('d="4"', 'd="4" r="19"') : VTT });
    vi.stubGlobal('fetch', fetch);

    await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

    expect(fetch.calls.map(call => call.url).filter(url => url.endsWith('.vtt')))
      .toEqual(requested.map(segment));
    service.stop();
  });

  // Nothing tells which of them have played.
  it('ends a poll at the third missing segment of a list without timing', async () => {
    const { video, service } = harness();
    const files = Array.from({ length: 8 }, (_, i) => `http://host/${String(i)}.vtt`);
    const manifest = MPD.replace(/<SegmentTemplate[^]*<\/SegmentTemplate>/,
      `<SegmentList>${files.map(url => `<SegmentURL media="${url}"/>`).join('')}</SegmentList>`);
    const fetch = faultFetch(url => url.endsWith('.mpd') ? { body: manifest }
      : files.indexOf(url) === 1 ? { body: VTT } : { status: 404 });
    vi.stubGlobal('fetch', fetch);

    await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

    expect(fetch.calls.map(call => call.url).filter(url => url.endsWith('.vtt'))).toEqual(files.slice(0, 4));
    service.stop();
  });

  describe('at the live edge, 60 s into the stream', () => {
    const listed = MPD.replace('static', 'dynamic').replace('t="20" d="4"', 't="40" d="4" r="4"');
    const numbered = MPD.replace('type="static"', 'type="dynamic" availabilityStartTime="2020-01-01T00:00:00Z"')
      .replace(/<SegmentTemplate[^]*<\/SegmentTemplate>/, '<SegmentTemplate media="sub-$Number$.vtt" startNumber="1" duration="4"/>');

    it.each([
      ['passes over a listed segment', listed, [40, 44, 48, 52, 56], 52, [40, 44, 48, 52, 56]],
      ['passes over a numbered segment once it has been out for a while', numbered, [11, 12, 13, 14, 15], 12, [11, 12, 13, 14, 15, 16]],
      ['ends a poll at a numbered segment that may only be early', numbered, [11, 12, 13, 14, 15], 13, [11, 12, 13]],
    ])('%s', async (_name, manifest, published, lacking, requested) => {
      const { video, service } = harness();
      vi.setSystemTime(Date.parse('2020-01-01T00:01:00Z'));
      Object.assign(video, { currentTime: 46, seekable: { length: 1, start: () => 0, end: () => 60 } });
      const segment = (name: number) => `http://host/sub-${String(name)}.vtt`;
      const fetch = faultFetch(url => url.endsWith('.mpd') ? { body: manifest }
        : url !== segment(lacking) && published.map(segment).indexOf(url) >= 0 ? { body: VTT } : { status: 404 });
      vi.stubGlobal('fetch', fetch);

      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

      expect(fetch.calls.map(call => call.url).filter(url => url.endsWith('.vtt')))
        .toEqual(requested.map(segment));
      service.stop();
    });

    it('waits for a numbered segment to finish before fetching it past a gap', async () => {
      const { video, service } = harness();
      onTestFinished(() => { service.stop(); });
      vi.setSystemTime(Date.parse('2020-01-01T00:01:00Z'));
      const fetch = faultFetch(url => url.endsWith('sub-12.vtt') ? { status: 404 } : { body: VTT });
      vi.stubGlobal('fetch', fetch);

      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' }, () => 46, numbered);
      const requests = () => fetch.calls.map(call => call.url);
      expect(requests()).toEqual([11, 12, 13, 14, 15].map(n => `http://host/sub-${String(n)}.vtt`));
      await vi.advanceTimersByTimeAsync(2000);
      expect(requests()).not.toContain('http://host/sub-16.vtt');
      await vi.advanceTimersByTimeAsync(2000);
      expect(requests()).toContain('http://host/sub-16.vtt');
    });

    it.each(['cached', 'fetched'])('catches a short line after two blocked polls with a %s MPD', async mode => {
      const { video, display, service } = harness();
      onTestFinished(() => { service.stop(); });
      const epoch = Date.parse('2020-01-01T00:00:00Z');
      vi.setSystemTime(epoch + 58_000);
      const clock = () => (Date.now() - epoch) / 1000 - 5;
      const fetch = faultFetch(url => {
        if (url.endsWith('.mpd')) return { body: numbered };
        if (url.endsWith('sub-16.vtt')) return { body: 'WEBVTT\n\n00:01:00.100 --> 00:01:00.800\nBravo\n' };
        return { body: 'WEBVTT\n', delayMs: url.endsWith('sub-15.vtt') ? 4500 : 0 };
      });
      vi.stubGlobal('fetch', fetch);
      const manifests = () => fetch.calls.filter(call => call.url.endsWith('.mpd')).length;

      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' }, clock, mode === 'cached' ? numbered : undefined);
      // Polls at 62 and 64 s both wait for segment 15, which arrives at 64.5 s.
      await vi.advanceTimersByTimeAsync(6000);
      const before = manifests();
      expect(fetch.calls.some(call => call.url.endsWith('sub-16.vtt'))).toBe(false);
      await vi.advanceTimersByTimeAsync(1500);
      expect(display.map(cue => cue.text)).toEqual(['Bravo']);
      expect(manifests() - before).toBe(mode === 'cached' ? 0 : 1);
    });

    it('does not poll past an unsettled numbered segment while its response is pending', async () => {
      const { video, service } = harness();
      onTestFinished(() => { service.stop(); });
      vi.setSystemTime(Date.parse('2020-01-01T00:01:00Z'));
      let attempts = 0;
      const fetch = faultFetch(url => {
        if (!url.endsWith('sub-14.vtt')) return { body: VTT };
        return ++attempts === 1 ? { status: 503 } : { status: 404, delayMs: 5500 };
      });
      vi.stubGlobal('fetch', fetch);

      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' }, () => 46, numbered);
      await vi.advanceTimersByTimeAsync(6000);
      expect(attempts).toBe(2);
      expect(fetch.calls.map(call => call.url)).not.toContain('http://host/sub-15.vtt');
      // At 68 s segment 14 has been complete for 12 s, so it no longer blocks the next poll.
      await vi.advanceTimersByTimeAsync(4000);
      expect(fetch.calls.map(call => call.url)).toContain('http://host/sub-15.vtt');
    });

    it.each(['external clock', 'empty seekable range'])('uses the MPD edge with an %s', async mode => {
      const { video, service } = harness();
      onTestFinished(() => { service.stop(); });
      vi.setSystemTime(Date.parse('2020-01-01T00:01:00Z'));
      const external = mode === 'external clock';
      if (!external) Object.assign(video, { currentTime: 46, seekable: { length: 0 } });
      const fetch = faultFetch(url => url.endsWith('.mpd') ? { body: numbered }
        : url.endsWith('sub-12.vtt') || url.endsWith('sub-13.vtt') ? { status: 404 } : { body: VTT });
      vi.stubGlobal('fetch', fetch);

      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' },
        external ? () => 46 : undefined, external ? numbered : undefined);

      // Segment 12 ended 12 s ago, but 13 may still be missing from the CDN.
      expect(fetch.calls.map(call => call.url).filter(url => url.endsWith('.vtt')))
        .toEqual([11, 12, 13].map(n => `http://host/sub-${String(n)}.vtt`));
    });
  });

  it('shows the lines of a segment slower than the poll once', async () => {
    const { cues, video, service } = harness();
    const fetch = faultFetch({
      // The second segment appears after start(), which reads the manifest twice.
      'http://host/stream.mpd': [{ body: MPD }, { body: MPD }, { body: MPD.replace('d="4"', 'd="4" r="1"') }],
      [SEGMENT]: { body: 'WEBVTT\n' },
      'http://host/sub-24.vtt': { body: VTT, delayMs: 5500 },
    });
    vi.stubGlobal('fetch', fetch);

    await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });
    await vi.advanceTimersByTimeAsync(14_000);

    expect(cues.map(cue => cue.text)).toEqual(['Alpha']);
    expect(fetch.calls.filter(call => call.url === 'http://host/sub-24.vtt')).toHaveLength(1);
    service.stop();
  });

  describe('with overlapping polls over a sliding window', () => {
    const MANIFEST = 'http://host/stream.mpd';
    const window = (start: number, count: number) =>
      MPD.replace('<S t="20" d="4"/>', `<S t="${String(start)}" d="4" r="${String(count - 1)}"/>`);
    const segment = (time: number) => `http://host/sub-${String(time)}.vtt`;
    const lines = (text: string) => VTT.replace('Alpha', text);

    async function play(plan: Record<string, Fault | Fault[]>) {
      const { cues, video, service } = harness();
      const fetch = faultFetch(plan);
      vi.stubGlobal('fetch', fetch);
      await service.start(video, MANIFEST, { lang: 'l1' });
      await vi.advanceTimersByTimeAsync(20_000);
      const shown = cues.map(cue => cue.text).sort();
      service.stop();
      return {
        lines: shown,
        loads: (time: number) => fetch.calls.filter(call => call.url === segment(time)).length,
      };
    }

    it('keeps the keys a newer poll added when a slow older poll ends', async () => {
      const result = await play({
        // start() reads the manifest twice.
        [MANIFEST]: [{ body: window(16, 1) }, { body: window(16, 1) }, { body: window(16, 2) }, { body: window(20, 2) }],
        [segment(16)]: { body: 'WEBVTT\n' },
        [segment(20)]: { body: lines('Alpha'), delayMs: 5500 },
        [segment(24)]: { body: lines('Bravo') },
      });

      expect(result.lines).toEqual(['Alpha', 'Bravo']);
      expect(result.loads(24)).toBe(1);
    });

    it('shows each line once when an older manifest arrives after a newer one', async () => {
      const result = await play({
        [MANIFEST]: [
          { body: window(20, 1) }, { body: window(20, 1) },
          { body: window(20, 1), delayMs: 3000 }, { body: window(24, 1) },
        ],
        [segment(20)]: { body: lines('Alpha') },
        [segment(24)]: { body: lines('Bravo') },
      });

      expect(result.lines).toEqual(['Alpha', 'Bravo']);
      expect(result.loads(20)).toBe(1);
      expect(result.loads(24)).toBe(1);
    });

    it('shows each line once when newer polls load the rest of a slow window', async () => {
      const result = await play({
        [MANIFEST]: [
          { body: window(16, 1) }, { body: window(16, 1) },
          { body: window(16, 3) }, { body: window(20, 2) }, { body: window(28, 1) },
        ],
        [segment(16)]: { body: 'WEBVTT\n' },
        [segment(20)]: { body: lines('Alpha'), delayMs: 5500 },
        [segment(24)]: { body: lines('Bravo') },
        [segment(28)]: { body: lines('Charlie') },
      });

      expect(result.lines).toEqual(['Alpha', 'Bravo', 'Charlie']);
      expect(result.loads(24)).toBe(1);
    });

    it('loads a segment that only the window of a slow poll lists', async () => {
      const result = await play({
        [MANIFEST]: [
          { body: window(16, 1) }, { body: window(16, 1) },
          { body: window(16, 3) }, { status: 503 }, { body: window(28, 1) },
        ],
        [segment(16)]: { body: 'WEBVTT\n' },
        [segment(20)]: { body: lines('Alpha'), delayMs: 5500 },
        [segment(24)]: { body: lines('Bravo') },
        [segment(28)]: { body: lines('Charlie') },
      });

      expect(result.lines).toEqual(['Alpha', 'Bravo', 'Charlie']);
    });

    // As when a CDN serves the live manifest from two caches of different ages.
    it('shows the newest line once when a manifest leaves its segment out for a moment', async () => {
      const result = await play({
        [MANIFEST]: [
          { body: window(16, 1) }, { body: window(16, 1) },
          { body: window(16, 2) }, { body: window(16, 1) }, { body: window(16, 2) },
        ],
        [segment(16)]: { body: 'WEBVTT\n' },
        [segment(20)]: { body: lines('Alpha') },
      });

      expect(result.lines).toEqual(['Alpha']);
      expect(result.loads(20)).toBe(1);
    });
  });

  it('loads a segment without lines once', async () => {
    const { video, service } = harness();
    const fetch = faultFetch({ 'http://host/stream.mpd': { body: MPD }, [SEGMENT]: { body: 'WEBVTT\n' } });
    vi.stubGlobal('fetch', fetch);

    await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });
    await vi.advanceTimersByTimeAsync(6000);

    expect(fetch.calls.filter(call => call.url === SEGMENT)).toHaveLength(1);
    service.stop();
  });

  describe('as the playhead moves', () => {
    // 100 s of video with one line per 4 s segment, named by the segment's time.
    const TIMES = Array.from({ length: 25 }, (_, i) => i * 4);
    const TEMPLATE = /<SegmentTemplate[^]*<\/SegmentTemplate>/;
    const TIMELINE = MPD.replace('<S t="20" d="4"/>', '<S t="0" d="4" r="24"/>');
    const LIST = MPD.replace(TEMPLATE, `<SegmentList timescale="1" duration="4">${
      TIMES.map(time => `<SegmentURL media="sub-${String(time)}.vtt"/>`).join('')
    }</SegmentList>`);
    const UNTIMED = LIST.replace(' timescale="1" duration="4"', '');
    const FILE = MPD.replace(TEMPLATE, '')
      .replace('<Representation id="s1"/>', '<Representation id="s1"><BaseURL>all.vtt</BaseURL></Representation>');
    const stamp = (time: number) => `00:0${String(Math.floor(time / 60))}:${String(time % 60).padStart(2, '0')}.000`;
    const line = (time: number) => `${stamp(time + 1)} --> ${stamp(time + 2)}\n${String(time)}\n`;

    async function play(manifest: string, { refused = '', offset = 0 } = {}) {
      const { cues, video, service } = harness();
      service.setOffset(offset);
      Object.assign(video, { seekable: { length: 1, start: () => 0, end: () => video.currentTime + 40 } });
      vi.stubGlobal('fetch', faultFetch(url => {
        if (url === refused) return { status: 404 };
        if (url.endsWith('.mpd')) return { body: manifest };
        const times = url.endsWith('all.vtt') ? TIMES : [Number(url.replace(/\D/g, ''))];
        return { body: `WEBVTT\n\n${times.map(line).join('\n')}` };
      }));
      onTestFinished(() => { service.stop(); });
      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });
      return {
        lines: () => cues.map(cue => Number(cue.text)).sort((a, b) => a - b),
        seek: async (time: number) => {
          video.currentTime = time;
          await vi.advanceTimersByTimeAsync(2000);
        },
      };
    }

    it.each([
      ['20 s in a SegmentTimeline', TIMELINE, 60],
      ['50 s in a SegmentTimeline', TIMELINE, 90],
      ['20 s in a SegmentList', LIST, 60],
      ['50 s in a SegmentList', LIST, 90],
      ['50 s in a SegmentList without timing', UNTIMED, 90],
      ['50 s in a single file', FILE, 90],
    ])('shows each line once after a seek back of %s', async (_name, manifest, from) => {
      const { lines, seek } = await play(manifest);

      await seek(from);
      await seek(40);

      expect(lines().filter(time => time >= 40)).toEqual(TIMES.filter(time => time >= 40));
    });

    it.each([['SegmentTimeline', TIMELINE], ['SegmentList', LIST]])('drops played lines of a %s even when every poll ends at a refused segment', async (_name, manifest) => {
      const { lines, seek } = await play(manifest, { refused: 'http://host/sub-64.vtt' });

      await seek(60);

      expect(lines()[0]).toBeGreaterThanOrEqual(28);
    });

    // Every other manifest comes from a cache that is two segments behind.
    it('forgets the segments that a rolling SegmentList without timing drops, and loads each once', async () => {
      const { cues, video, service } = harness();
      onTestFinished(() => { service.stop(); });
      let first = 0;
      let polls = 0;
      const fetch = faultFetch((url) => {
        const time = Number(url.replace(/\D/g, ''));
        // Every other segment has no lines.
        if (!url.endsWith('.mpd')) return { body: `WEBVTT\n\n${time % 8 ? '' : line(time)}` };
        const from = Math.max(0, first - (polls++ % 2 ? 8 : 0));
        return { body: UNTIMED.replace('static', 'dynamic').replace(/<SegmentURL.*\/>/,
          [0, 4, 8, 12, 16].map(time => `<SegmentURL media="sub-${String(from + time)}.vtt"/>`).join('')) };
      });
      vi.stubGlobal('fetch', fetch);
      video.currentTime = 0;
      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

      for (; first < 400; first += 4) {
        video.currentTime = first;
        await vi.advanceTimersByTimeAsync(4000);
      }

      const seen = (service as unknown as { seen: Map<string, unknown> }).seen;
      const times = Array.from(seen.keys()).map(key => Number(key.replace(/\D/g, '')));
      // Those a manifest listed in the last 30 s of 396.
      expect(times).toEqual([360, 364, 368, 372, 376, 380, 384, 388, 392, 396, 400, 404, 408, 412]);
      expect(cues.map(cue => Number(cue.text))).toEqual(times.filter(time => time % 8 === 0));
      const loads = fetch.calls.map(call => call.url).filter(url => url.endsWith('.vtt'));
      expect(loads).toHaveLength(new Set(loads).size);
    });

    it('bounds a rolling untimed list while paused and resumes at the new position', async () => {
      const { cues, video, service } = harness();
      onTestFinished(() => { service.stop(); });
      let first = 20;
      const fetch = faultFetch(url => {
        if (url.endsWith('.mpd')) {
          return { body: UNTIMED.replace('static', 'dynamic').replace(/<SegmentURL.*\/>/,
            `<SegmentURL media="sub-${String(first)}.vtt"/>`) };
        }
        const time = Number(url.replace(/\D/g, ''));
        return { body: `WEBVTT\n\n${time % 8 ? line(time) : ''}` };
      });
      vi.stubGlobal('fetch', fetch);
      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

      await vi.advanceTimersByTimeAsync(32_000);
      const requests = fetch.calls.length;
      for (first = 24; first < 100; first += 4) {
        await vi.advanceTimersByTimeAsync(4000);
      }
      expect(fetch.calls).toHaveLength(requests);
      expect(cues.map(cue => cue.text)).toEqual(['20']);

      video.currentTime = first;
      await vi.advanceTimersByTimeAsync(2000);
      expect(cues.map(cue => cue.text)).toEqual(['100']);
    });

    it('forgets a segment without timing that only one manifest listed', async () => {
      const { video, service } = harness();
      onTestFinished(() => { service.stop(); });
      const list = (name: string) => UNTIMED.replace(/<SegmentURL.*\/>/, `<SegmentURL media="${name}.vtt"/>`);
      vi.stubGlobal('fetch', faultFetch(url => ({ body: url.endsWith('.mpd') ? list(video.currentTime < 60 ? 'a' : 'b') : 'WEBVTT\n' })));
      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

      video.currentTime = 60;
      await vi.advanceTimersByTimeAsync(2000);

      expect(Array.from((service as unknown as { seen: Map<string, unknown> }).seen.keys())).toEqual(['http://host/b.vtt']);
    });

    it('keeps a played line that a subtitle offset has yet to show', async () => {
      const { lines, seek } = await play(TIMELINE, { offset: 40 });

      await seek(60);

      expect(lines()).toContain(20);
    });
  });

  // Segments of an MPD only the service could read go out without its headers.
  it('turns off when a service-read MPD has its first segment refused', async () => {
    const { video, service } = harness();
    const onUnavailable = vi.fn();
    vi.stubGlobal('fetch', faultFetch({ [SEGMENT]: { status: 403 } }));

    await service.start(video, 'http://host/stream.mpd', { lang: 'l1' }, undefined, MPD, onUnavailable);

    expect(onUnavailable.mock.calls).toEqual([['segment_http_403']]);
    expect(service.active).toBe(false);
  });

  describe('with a line that runs on into the next segment', () => {
    const window = (count: number) => MPD.replace('d="4"', `d="4" r="${String(count - 1)}"`);

    it.each([
      ['half a second', '00:00:23.500 --> 00:00:25.000', 23.5, 25],
      ['two seconds', '00:00:22.000 --> 00:00:25.000', 22, 25],
      ['no time', '00:00:24.000 --> 00:00:26.000', 24, 26],
    ])('shows it once when it began %s before it', async (_name, times, startTime, endTime) => {
      const { cues, video, service } = harness();
      const body = `WEBVTT\n\n${times}\nAlpha\n`;
      vi.stubGlobal('fetch', faultFetch({
        'http://host/stream.mpd': { body: window(2) }, [SEGMENT]: { body }, 'http://host/sub-24.vtt': { body },
      }));

      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

      expect(cues).toEqual([expect.objectContaining({ startTime, endTime, text: 'Alpha' })]);
      service.stop();
    });

    it('shows it once in the first seconds, when its copy could be segment-relative', async () => {
      const { cues, video, service } = harness();
      video.currentTime = 0;
      const body = 'WEBVTT\n\n00:00:02.000 --> 00:00:05.000\nAlpha\n';
      vi.stubGlobal('fetch', faultFetch(url => ({ body: url.endsWith('.mpd') ? window(2).replace('t="20"', 't="0"') : body })));

      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

      expect(cues).toEqual([expect.objectContaining({ startTime: 2, endTime: 5, text: 'Alpha' })]);
      service.stop();
    });

    // Both segments hold a line of their own that looks like the other one's copy.
    it.each([
      ['the same words', 'd="4" r="1"', '', '00:00:01.000 --> 00:00:02.000', [1, 5]],
      ['a piece of one long line', 'd="192512" r="1"', 'timescale="48000"', '00:00:00.000 --> 00:00:04.011', [0, 4.010667]],
    ])('keeps %s in two segment-relative segments', async (_name, timing, timescale, times, starts) => {
      const { cues, video, service } = harness();
      video.currentTime = 0;
      const manifest = MPD.replace('t="20" d="4"', `t="0" ${timing}`).replace('timescale="1"', timescale || 'timescale="1"');
      vi.stubGlobal('fetch', faultFetch(url => ({ body: url.endsWith('.mpd') ? manifest : `WEBVTT\n\n${times}\nAlpha\n` })));

      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

      expect(cues.map(cue => Math.round((cue as unknown as VTTCue).startTime * 1e6) / 1e6)).toEqual(starts);
      service.stop();
    });

    // Such as the pieces of one long line. The first segment has none.
    it.each([
      ['after a shorter first segment', '<S t="0" d="2"/><S d="4" r="2"/>', '00:00:00.000 --> 00:00:04.000', [2, 6, 10]],
      ['in equal segments', '<S t="0" d="4" r="2"/>', '00:00:02.000 --> 00:00:05.000', [6, 10]],
    ])('keeps the same segment-relative line of several segments %s', async (_name, timeline, times, starts) => {
      const { cues, video, service } = harness();
      video.currentTime = 0;
      const manifest = MPD.replace('<S t="20" d="4"/>', timeline);
      vi.stubGlobal('fetch', faultFetch(url => ({
        body: url.endsWith('.mpd') ? manifest : url.endsWith('sub-0.vtt') ? 'WEBVTT\n' : `WEBVTT\n\n${times}\nAlpha\n`,
      })));

      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

      expect(cues.map(cue => (cue as unknown as VTTCue).startTime)).toEqual(starts);
      service.stop();
    });

    it('keeps a line that one segment-relative segment holds twice', async () => {
      const { cues, video, service } = harness();
      video.currentTime = 0;
      const line = '00:00:01.000 --> 00:00:05.000\nAlpha\n';
      vi.stubGlobal('fetch', faultFetch({
        'http://host/stream.mpd': { body: MPD.replace('<S t="20" d="4"/>', '<S t="0" d="4"/><S d="16"/>') },
        'http://host/sub-0.vtt': { body: 'WEBVTT\n' },
        'http://host/sub-4.vtt': { body: `WEBVTT\n\n${line}\n${line}` },
      }));

      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

      expect(cues.map(cue => (cue as unknown as VTTCue).startTime)).toEqual([5, 5]);
      service.stop();
    });

    it('keeps both positions of a repeated relative cue crossing the segment end', async () => {
      const { cues, video, service } = harness();
      onTestFinished(() => { service.stop(); });
      video.currentTime = 0;
      const times = '00:00:02.000 --> 00:00:05.000';
      vi.stubGlobal('fetch', faultFetch({
        'http://host/stream.mpd': { body: window(2).replace('t="20"', 't="0"') },
        'http://host/sub-0.vtt': { body: 'WEBVTT\n' },
        'http://host/sub-4.vtt': { body: `WEBVTT\n\n${times} line:10%\nAlpha\n\n${times} line:80%\nAlpha\n` },
      }));

      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });

      expect(cues.map(c => [c.startTime, c.endTime, c.line])).toEqual([[6, 9, 10], [6, 9, 80]]);
    });

    // The first segment is refused once and then slow, so the later ones load before it.
    it.each([
      ['the next segment loads', 2, '00:00:02.000 --> 00:00:05.000', [2, 5]],
      ['the next two segments load', 3, '00:00:02.000 --> 00:00:09.000', [2, 9]],
    ])('shows it once in the first seconds when %s first', async (_name, count, times, expected) => {
      const { cues, video, service } = harness();
      video.currentTime = 0;
      const body = `WEBVTT\n\n${times}\nAlpha\n`;
      const segment = (index: number) => `http://host/sub-${String(index * 4)}.vtt`;
      vi.stubGlobal('fetch', faultFetch({
        'http://host/stream.mpd': { body: window(count).replace('t="20"', 't="0"') },
        [segment(0)]: [{ status: 500 }, { body, delayMs: 5000 }],
        [segment(1)]: { body },
        [segment(2)]: { body },
      }));

      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });
      await vi.advanceTimersByTimeAsync(10_000);

      expect(cues.map(cue => [(cue as unknown as VTTCue).startTime, (cue as unknown as VTTCue).endTime])).toEqual([expected]);
      service.stop();
    });

    it.each([
      ['video', 4], ['external', 4], ['video', 6], ['external', 6],
    ] as const)('shows both repeats on the %s clock with a %ds second segment arriving first', async (clock, duration) => {
      const { cues, display, video, service } = harness();
      onTestFinished(() => { service.stop(); });
      const epoch = Date.now();
      const now = () => (Date.now() - epoch) / 1000;
      if (clock === 'video') Object.defineProperty(video, 'currentTime', { get: now });
      const active = () => clock === 'external' ? display : cues.filter(c => c.startTime <= now() && now() < c.endTime);
      // Adding four seconds to 2.001 does not yield exactly 6.001.
      const first = '00:00:02.001 --> 00:00:05.001 line:10%\nAlpha\n';
      const second = '00:00:06.001 --> 00:00:09.001 line:80%\nAlpha\n';
      vi.stubGlobal('fetch', faultFetch({
        'http://host/stream.mpd': { body: MPD.replace('<S t="20" d="4"/>',
          `<S t="0" d="4"/><S d="${String(duration)}"/><S d="4"/>`) },
        'http://host/sub-0.vtt': [{ status: 500 }, { body: `WEBVTT\n\n${first}`, delayMs: 5000 }],
        'http://host/sub-4.vtt': { body: `WEBVTT\n\n${first}\n${second}` },
        [`http://host/sub-${String(4 + duration)}.vtt`]: { body: duration === 4 ? `WEBVTT\n\n${second}` : 'WEBVTT\n' },
      }));

      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' }, clock === 'external' ? now : undefined);
      await vi.advanceTimersByTimeAsync(4500);
      expect.soft(active()).toEqual([expect.objectContaining({ text: 'Alpha', line: 10 })]);
      await vi.advanceTimersByTimeAsync(2000);
      expect.soft(active()).toEqual([expect.objectContaining({ text: 'Alpha', line: 80 })]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(active()).toEqual([expect.objectContaining({ text: 'Alpha', line: 80 })]);
      expect(cues).toHaveLength(2);
      expect(cues).toEqual(expect.arrayContaining([
        expect.objectContaining({ startTime: 2.001, endTime: 5.001, text: 'Alpha' }),
        expect.objectContaining({ startTime: 6.001, endTime: 9.001, text: 'Alpha' }),
      ]));
    });

    it('shows it once when the next segment loads first', async () => {
      const { cues, video, service } = harness();
      const body = 'WEBVTT\n\n00:00:26.000 --> 00:00:29.000\nAlpha\n';
      vi.stubGlobal('fetch', faultFetch({
        // start() reads the manifest twice.
        'http://host/stream.mpd': [{ body: window(1) }, { body: window(1) }, { body: window(3) }],
        [SEGMENT]: { body: 'WEBVTT\n' },
        'http://host/sub-24.vtt': { body, delayMs: 5500 },
        'http://host/sub-28.vtt': { body },
      }));

      await service.start(video, 'http://host/stream.mpd', { lang: 'l1' });
      await vi.advanceTimersByTimeAsync(10_000);

      expect(cues).toEqual([expect.objectContaining({ startTime: 26, endTime: 29, text: 'Alpha' })]);
      service.stop();
    });
  });
});
