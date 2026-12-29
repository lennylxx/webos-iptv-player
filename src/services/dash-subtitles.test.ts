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

  it('keeps dedupe keys bounded to the current manifest window', async () => {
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
    segmentTime = 24;
    video.currentTime = 24;
    await (service as unknown as {
      refresh(url: string, want: { lang: string }, gen: number): Promise<void>;
      gen: number;
    }).refresh('http://host/stream.mpd', { lang: 'l1' },
      (service as unknown as { gen: number }).gen);

    expect(Array.from((service as unknown as { seen: Set<string> }).seen))
      .toEqual(['http://host/sub-24.vtt']);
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
    const cues: Array<{ text: string }> = [];
    const track = {
      mode: 'disabled',
      cues,
      addCue: (cue: { text: string }) => cues.push(cue),
      removeCue: (cue: { text: string }) => { cues.splice(cues.indexOf(cue), 1); },
    };
    const video = {
      currentTime: 20,
      seekable: { length: 1, start: () => 20, end: () => 24 },
      addTextTrack: () => track,
    } as unknown as HTMLVideoElement;
    return { cues, video, service: new DashSubtitles() };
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

    it('ignores a manifest that arrives after a newer one', async () => {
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

    it('leaves the rest of its window to a newer poll once one has read the manifest', async () => {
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
});
