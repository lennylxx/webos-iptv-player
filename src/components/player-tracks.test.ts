// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type Mock, type MockInstance } from 'vitest';
import type { Channel, VodPlayback } from '../types';
import { channelKey } from '../utils/channel';
import * as subtitleTracks from '../utils/subtitle-tracks';
import { iso6392BTo1 } from 'iso-639-2/2b-to-1';
import { iso6392TTo1 } from 'iso-639-2/2t-to-1';
import { setLocale } from '../i18n';
import { ParentalControlService } from '../services/parental-control';
import { StorageService } from '../services/storage-service';
import type { PlayerPipeline } from './player-pipeline';
import {
  ASS_SUBTITLE_BASE,
  PlayerTracks,
  VOD_SUBTITLE_BASE,
} from './player-tracks';

const { subtitleSearchServiceMock } = vi.hoisted(() => {
  let available = false;
  return {
    subtitleSearchServiceMock: {
      isAvailable: () => available,
      search: vi.fn(),
      download: vi.fn(async () => ({
        text: 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nhi\n',
        format: 'srt' as const,
      })),
      setAvailable: (value: boolean) => { available = value; },
    },
  };
});

vi.mock('../services/storage-service', () => ({
  StorageService: {
    getAudioPref: vi.fn(() => null),
    setAudioPref: vi.fn(),
    getSubtitlePref: vi.fn(() => null),
    setSubtitlePref: vi.fn(),
    getSubtitleOffset: vi.fn(() => 0),
    setSubtitleOffset: vi.fn(),
    getPickedOnlineSub: vi.fn(() => null),
    setPickedOnlineSub: vi.fn(),
    getOnlineSubtitleConfig: vi.fn(() => ({
      preferredLanguage: '',
      subdl: { apiKey: '' },
      assrt: { apiKey: '' },
      opensubtitles: {
        apiKey: '',
        username: '',
        password: '',
        token: '',
        tokenTs: 0,
      },
    })),
  },
}));

vi.mock('./toast', () => ({ showToast: vi.fn() }));
vi.mock('../services/subtitle-search/subtitle-search-service', () => ({
  subtitleSearchService: subtitleSearchServiceMock,
}));
const { suggestSearchTitle } = vi.hoisted(() => ({ suggestSearchTitle: vi.fn() }));
vi.mock('../services/subtitle-search/ai-title', () => ({
  SUBTITLE_TITLE_FEATURE: 'subtitle-title',
  suggestSearchTitle,
}));
vi.mock('../services/llm/llm-service', () => ({
  LlmService: { isReady: vi.fn(() => false), runText: vi.fn(), contextTokens: () => 16000, outputCap: () => 0 },
}));
// The ASS overlay's renderer: each instance records the file it draws.
const { assContents } = vi.hoisted(() => ({ assContents: [] as string[] }));
vi.mock('assjs', () => ({
  default: class {
    constructor(content: string) { assContents.push(content); }
    destroy(): void {}
    show(): void {}
    hide(): void {}
  },
}));
vi.mock('../services/idb-cache', () => ({
  getCachedSubtitle: vi.fn(),
  setCachedSubtitle: vi.fn(),
}));
const { probeMkvSubtitles } = vi.hoisted(() => ({
  probeMkvSubtitles: vi.fn(async (): Promise<{ outcome: string; tracks?: unknown[]; audioTracks?: Array<{ language: string; isDefault: boolean }> }> => ({ outcome: 'none' })),
}));
vi.mock('../services/mkv-embedded-subtitles', () => ({ probeMkvSubtitles }));

import { Focus } from '../navigation/focus-scope';
import { getCachedSubtitle } from '../services/idb-cache';
import { LlmError } from '../services/llm/client';
import { LlmService, type LlmTextTask } from '../services/llm/llm-service';
import { showToast } from './toast';
import { subtitleSummary } from '../utils/stream-info';
import { AssTranslationDoc } from '../services/ass-translation';

const CHANNEL: Channel = {
  id: 'ch1',
  name: 'Alpha',
  logo: '',
  group: 'Group 1',
  url: 'http://host/a',
  extras: null,
  playlistIds: [],
  catchup: '',
  catchupSource: '',
  catchupDays: 0,
};

function pipeline(overrides: Partial<PlayerPipeline> = {}): PlayerPipeline {
  return {
    isMseActive: () => false,
    mseAudioOptions: () => [],
    setMseAudioTrack: () => false,
    mseSubtitleOptions: () => [],
    setMseSubtitleTrack: () => false,
    lunaClock: () => null,
    isLunaActive: () => false,
    lunaAudioTracks: () => [],
    selectLunaAudio: () => Promise.resolve(false),
    ...overrides,
  } as PlayerPipeline;
}

function audioTrack(enabled: boolean, label: string, language: string) {
  return { enabled, label, language };
}

function textTrack(mode: TextTrackMode, label: string, language = '') {
  return { kind: 'subtitles', label, language, mode };
}

function vodRequest(overrides: Partial<VodPlayback> = {}): VodPlayback {
  return {
    accountId: 'x1',
    itemId: '10',
    kind: 'vod',
    title: 'Video 1',
    poster: '',
    url: 'http://host/v',
    resumeSecs: 0,
    subtitles: [],
    onBack: vi.fn(),
    ...overrides,
  };
}

function trackInternals(instance: PlayerTracks): Record<string, unknown> {
  return instance as unknown as Record<string, unknown>;
}

afterEach(() => {
  Focus.uninstall();
});

describe('PlayerTracks', () => {
  let video: HTMLVideoElement;
  let channel: Channel | null;
  let vod: VodPlayback | null;
  let tracks: PlayerTracks;

  beforeEach(() => {
    vi.clearAllMocks();
    subtitleSearchServiceMock.setAvailable(false);
    vi.mocked(StorageService.getAudioPref).mockReturnValue(null);
    vi.mocked(StorageService.getSubtitlePref).mockReturnValue(null);
    vi.mocked(StorageService.getSubtitleOffset).mockReturnValue(0);
    vi.mocked(StorageService.getPickedOnlineSub).mockReturnValue(null);
    channel = CHANNEL;
    vod = null;
    video = {
      audioTracks: undefined,
      textTracks: [] as unknown as TextTrackList,
    } as unknown as HTMLVideoElement;
    tracks = new PlayerTracks(pipeline(), {
      getVideoElement: () => video,
      getChannel: () => channel,
      getVod: () => vod,
      playbackLabel: () => 'session=1 load=7',
    });
  });

  // Native path with a collapsed manifest: 3 declared renditions but the TV
  // exposes only 2 tracks (two share a language). The manifest non-conformantly
  // tags two renditions DEFAULT=YES; the picker must still check exactly one row
  // — the track actually enabled — not every manifest default.
  it('checks only the playing track, not every manifest DEFAULT', () => {
    video = {
      audioTracks: {
        length: 2,
        0: audioTrack(true, '', 'l1'),
        1: audioTrack(false, '', 'l2'),
      },
    } as unknown as HTMLVideoElement;
    (tracks as unknown as { manifestAudio: unknown[] }).manifestAudio = [
      { name: 'Track 1', lang: 'l1', isDefault: true },
      { name: 'Track 2', lang: 'l2', isDefault: true },
      { name: 'Track 3', lang: 'l1', isDefault: false },
    ];

    const options = tracks.getAudioTracks();
    expect(options.map((item) => item.active)).toEqual([true, false, false]);
    expect(options[2].available).toBe(false); // collapsed alternate grayed out
  });

  it('switches a native audio track and persists the live preference keys', () => {
    const audio = [
      audioTrack(true, 'Track 1', 'l1'),
      audioTrack(false, 'Track 2', 'l2'),
    ];
    video = { audioTracks: audio } as unknown as HTMLVideoElement;

    tracks.selectAudioTrack(1);

    expect(audio.map(item => item.enabled)).toEqual([false, true]);
    expect(StorageService.setAudioPref).toHaveBeenCalledWith(
      channelKey(CHANNEL),
      { name: 'Track 2', lang: 'l2' },
    );
    tracks.applyNativeAudioSelection();
    expect(StorageService.getAudioPref).toHaveBeenCalledWith(channelKey(CHANNEL));
  });

  it('self-renders a forced live subtitle from the manifest', () => {
    const subs = {
      start: vi.fn(),
      stop: vi.fn(),
      setOffset: vi.fn(),
      owns: vi.fn(() => false),
    };
    (tracks as unknown as { subs: unknown }).subs = subs;

    tracks.applyManifest({
      audio: [],
      subtitles: [
        { name: 'Track 1', lang: 'l1', isDefault: true, isForced: false },
        { name: 'Track 2', lang: 'l2', isDefault: false, isForced: true },
      ],
      closedCaptions: [],
      variants: [], qualityTiers: [],
      masterUrl: 'http://host/master.m3u8',
    });

    expect(subs.start).toHaveBeenCalledWith(
      video,
      'http://host/master.m3u8',
      { name: 'Track 2', lang: 'l2' },
      { masterText: undefined },
    );
    expect(tracks.getSubtitleTracks().map(item => item.active))
      .toEqual([false, true]);
  });

  describe('subtitles from a manifest only the bundled service could read', () => {
    const MASTER = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="Track 1",LANGUAGE="l1",URI="s.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000,SUBTITLES="s"',
      'v.m3u8',
    ].join('\n');
    const MPD = `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
      <Period><AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <BaseURL>sub.vtt</BaseURL><Representation id="s1"/>
      </AdaptationSet></Period></MPD>`;
    let fetched: string[];

    beforeEach(() => {
      fetched = [];
      // The page is refused everything but the subtitle files themselves.
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        fetched.push(url);
        if (url.endsWith('/b/s.m3u8')) {
          return { ok: true, status: 200, url, text: async () => '#EXTM3U\n#EXT-X-TARGETDURATION:4\n' };
        }
        if (url.endsWith('/b/sub.vtt')) return { ok: true, status: 200, url, text: async () => 'WEBVTT\n' };
        return { ok: false, status: 403, url, text: async () => '' };
      }));
      vi.stubGlobal('VTTCue', class {});
      video = {
        currentTime: 0,
        seekable: { length: 0 },
        textTracks: { length: 0 },
        addTextTrack: () => ({ mode: 'disabled', cues: [], addCue: () => {}, removeCue: () => {} }),
        addEventListener: () => {},
        removeEventListener: () => {},
      } as unknown as HTMLVideoElement;
      trackInternals(tracks).pipeline = pipeline({ lunaClock: () => () => 42, isLunaActive: () => true });
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      tracks.resetForLoad();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it('starts an HLS pick from the service text without reading the master again', async () => {
      tracks.applyManifest({
        audio: [],
        subtitles: [{ name: 'Track 1', lang: 'l1', isDefault: false, isForced: false }],
        closedCaptions: [],
        variants: [], qualityTiers: [],
        masterUrl: 'http://host/b/a.m3u8',
        masterText: MASTER,
      });

      tracks.selectSubtitleTrack(0);

      await vi.waitFor(() => expect(fetched).toContain('http://host/b/s.m3u8'));
      expect(fetched).not.toContain('http://host/b/a.m3u8');
      expect(tracks.getSubtitleTracks()).toEqual([expect.objectContaining({ active: true, available: true })]);
    });

    it('starts a DASH pick from the service text without reading the MPD again', async () => {
      tracks.applyManifest({
        audio: [],
        subtitles: [{
          name: 'Track 1', lang: 'l1', isDefault: false, isForced: false,
          dash: { kind: 'webvtt', url: 'http://host/b/sub.vtt' },
        }],
        closedCaptions: [],
        variants: [], qualityTiers: [],
        masterUrl: 'http://host/b/a.mpd',
        masterText: MPD,
      });

      tracks.selectSubtitleTrack(0);

      await vi.waitFor(() => expect(fetched).toContain('http://host/b/sub.vtt'));
      expect(fetched).not.toContain('http://host/b/a.mpd');
    });

    it.each([
      ['Luna', () => () => 42],
      ['the video element', () => null],
    ])('resets a DASH pick on %s to Off when the page is refused its first segment', async (_name, lunaClock) => {
      const lines: string[] = [];
      vi.mocked(console.log).mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')); });
      trackInternals(tracks).pipeline = pipeline({ lunaClock, isLunaActive: () => lunaClock() !== null });
      const onChanged = vi.fn();
      (trackInternals(tracks).options as { onChanged?: () => void }).onChanged = onChanged;
      tracks.applyManifest({
        audio: [],
        subtitles: [{
          name: 'Track 1', lang: 'l1', isDefault: false, isForced: false,
          dash: { kind: 'webvtt', url: 'http://host/c/sub.vtt' },
        }],
        closedCaptions: [],
        variants: [], qualityTiers: [],
        masterUrl: 'http://host/c/a.mpd',
        masterText: MPD.replace('sub.vtt', 'http://host/c/sub.vtt'),
      });

      tracks.selectSubtitleTrack(0);

      await vi.waitFor(() => expect(tracks.getSubtitleTracks())
        .toEqual([expect.objectContaining({ active: false, available: false })]));
      expect(onChanged).toHaveBeenCalledTimes(1);
      const lunaEvents = lines.filter(line => /event=subtitles\.luna\.(unavailable|reset)/.test(line));
      // The element plays a Luna fallback; it reports nothing as Luna.
      expect(lunaEvents).toEqual(lunaClock() ? [
        expect.stringContaining('event=subtitles.luna.unavailable session=1 load=7 stage=render reason=segment_http_403'),
        expect.stringContaining('event=subtitles.luna.reset session=1 load=7 index=0 reason=segment_http_403'),
      ] : []);
      expect(StorageService.setSubtitlePref).toHaveBeenLastCalledWith(
        channelKey(CHANNEL), { off: false, name: 'Track 1', lang: 'l1' });
      // Stopped: the 2 s refresh never asks again.
      const count = fetched.length;
      await new Promise(resolve => setTimeout(resolve, 2100));
      expect(fetched).toHaveLength(count);
    });

    it('keeps polling a DASH pick whose first segment is not found yet', async () => {
      const lines: string[] = [];
      vi.mocked(console.log).mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')); });
      tracks.applyManifest({
        audio: [],
        subtitles: [{
          name: 'Track 1', lang: 'l1', isDefault: false, isForced: false,
          dash: { kind: 'webvtt', url: 'http://host/d/sub.vtt' },
        }],
        closedCaptions: [],
        variants: [], qualityTiers: [],
        masterUrl: 'http://host/d/a.mpd',
        masterText: MPD.replace('sub.vtt', 'http://host/d/sub.vtt'),
      });
      vi.mocked(fetch).mockImplementation(async (url: string | URL | Request) => {
        fetched.push(String(url));
        return { ok: false, status: 404, url, text: async () => '' } as unknown as Response;
      });

      tracks.selectSubtitleTrack(0);

      await vi.waitFor(() => expect(fetched).toContain('http://host/d/sub.vtt'));
      await vi.waitFor(() => expect(fetched.filter(url => url === 'http://host/d/sub.vtt')).toHaveLength(2),
        { timeout: 3000 });
      expect(tracks.getSubtitleTracks()).toEqual([expect.objectContaining({ active: true, available: true })]);
      expect(lines.join('\n')).not.toContain('event=subtitles.luna.reset');
    });
  });

  it('switches between native and ASS VOD subtitles', () => {
    subtitleSearchServiceMock.setAvailable(true);
    const native = textTrack('showing', 'Track 1');
    video = { textTracks: [native] } as unknown as HTMLVideoElement;
    vod = {
      accountId: 'x1',
      itemId: '10',
      kind: 'vod',
      title: 'Video 1',
      poster: '',
      url: 'http://host/v',
      resumeSecs: 0,
      subtitles: [],
      onBack: vi.fn(),
    };
    const assSubs = { show: vi.fn(), hide: vi.fn(), setOffset: vi.fn() };
    const internals = tracks as unknown as {
      vodAssSidecars: unknown[];
      assSubs: typeof assSubs;
    };
    internals.vodAssSidecars = [
      { id: 's1', name: 'Track 2', lang: 'l2', url: 'http://host/a.ass' },
    ];
    internals.assSubs = assSubs;

    expect(tracks.getSubtitleTracks().map(item => item.index))
      .toEqual([0, ASS_SUBTITLE_BASE]);
    expect(tracks.subtitleSearchAvailable()).toBe(true);
    tracks.selectSubtitleTrack(ASS_SUBTITLE_BASE);
    expect(native.mode).toBe('disabled');
    expect(assSubs.show).toHaveBeenCalledWith(0);

    tracks.selectSubtitleTrack(0);
    expect(native.mode).toBe('showing');
    expect(assSubs.hide).toHaveBeenCalled();
  });

  describe('subtitle self-render (webOS native path)', () => {
    // In-manifest WebVTT is self-rendered on the native path. Inject a fake
    // controller so we can assert what gets rendered without real fetches, and
    // drive the native branch with a controlled non-HLS PlayerPipeline.
    let subs: {
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      active: boolean;
      setOffset: ReturnType<typeof vi.fn>;
      owns: ReturnType<typeof vi.fn>;
    };
    let dashSubs: typeof subs;

    const rendition = (
      name: string,
      lang: string,
      over: { isDefault?: boolean; isForced?: boolean } = {},
    ) => ({
      name,
      lang,
      isDefault: !!over.isDefault,
      isForced: !!over.isForced,
    });

    const setup = (manifestSubtitles: unknown[], selfRenderIndex = -1) => {
      subs = {
        start: vi.fn(),
        stop: vi.fn(),
        active: false,
        setOffset: vi.fn(),
        owns: vi.fn(() => false),
      };
      dashSubs = {
        start: vi.fn(),
        stop: vi.fn(),
        active: false,
        setOffset: vi.fn(),
        owns: vi.fn(() => false),
      };
      video = { textTracks: { length: 0 } } as unknown as HTMLVideoElement;
      channel = CHANNEL;
      vod = null;
      const internals = trackInternals(tracks);
      internals.subs = subs;
      internals.dashSubs = dashSubs;
      internals.manifestSubtitles = manifestSubtitles;
      internals.masterUrl = 'http://host/master.m3u8';
      internals.selfRenderIndex = selfRenderIndex;
    };
    const applySelfRender = () => (
      tracks as unknown as { applySelfRenderSelection(): void }
    ).applySelfRenderSelection();

    it('does not self-render a DEFAULT-only rendition on tune-in (off unless forced)', () => {
      setup([rendition('Track 1', 'l1', { isDefault: true })]);
      applySelfRender();
      expect(subs.start).not.toHaveBeenCalled();
    });

    it('auto-self-renders a FORCED rendition on tune-in', () => {
      setup([
        rendition('Track 1', 'l1', { isDefault: true }),
        rendition('Track 2', 'l2', { isForced: true }),
      ]);
      applySelfRender();
      expect(subs.start).toHaveBeenCalledWith(
        video,
        'http://host/master.m3u8',
        { name: 'Track 2', lang: 'l2' },
        { masterText: undefined },
      );
    });

    it('re-applies a saved subtitle pick on tune-in', () => {
      setup([rendition('Track 1', 'l1'), rendition('Track 2', 'l2')]);
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({
        off: false,
        name: 'Track 2',
        lang: 'l2',
      });
      applySelfRender();
      expect(subs.start).toHaveBeenCalledWith(
        video,
        expect.any(String),
        { name: 'Track 2', lang: 'l2' },
        { masterText: undefined },
      );
    });

    it('stays off when the saved pref is an explicit off (survives re-tune)', () => {
      setup([rendition('Track 1', 'l1', { isDefault: true })]);
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({
        off: true,
        name: '',
        lang: '',
      });
      applySelfRender();
      expect(subs.start).not.toHaveBeenCalled();
    });

    it('selecting a subtitle self-renders it and remembers the pick', () => {
      setup([rendition('Track 1', 'l1'), rendition('Track 2', 'l2')]);
      tracks.selectSubtitleTrack(1);
      expect(subs.start).toHaveBeenCalledWith(
        video,
        'http://host/master.m3u8',
        { name: 'Track 2', lang: 'l2' },
        { masterText: undefined },
      );
      expect(StorageService.setSubtitlePref).toHaveBeenCalledWith(
        channelKey(CHANNEL),
        { off: false, name: 'Track 2', lang: 'l2' },
      );
    });

    it('selecting Off stops self-render and remembers off', () => {
      setup([rendition('Track 1', 'l1')], 0);
      tracks.selectSubtitleTrack(-1);
      expect(subs.stop).toHaveBeenCalled();
      expect(dashSubs.stop).toHaveBeenCalled();
      expect(StorageService.setSubtitlePref).toHaveBeenCalledWith(
        channelKey(CHANNEL),
        { off: true, name: '', lang: '' },
      );
    });

    it('routes DASH WebVTT to the DASH self-renderer', () => {
      setup([{
        ...rendition('Track 1', 'l1'),
        dash: { kind: 'webvtt', url: 'http://host/sub.vtt' },
      }]);
      trackInternals(tracks).masterUrl = 'http://host/stream.mpd';

      tracks.selectSubtitleTrack(0);

      expect(subs.start).not.toHaveBeenCalled();
      expect(dashSubs.start).toHaveBeenCalledWith(
        video,
        'http://host/stream.mpd',
        { name: 'Track 1', lang: 'l1' },
        undefined,
        undefined,
        undefined,
      );
    });

    it("self-renders DASH WebVTT on Luna's clock and stops it with the path", () => {
      setup([{
        ...rendition('Track 1', 'l1'),
        dash: { kind: 'webvtt', url: 'http://host/sub.vtt' },
      }]);
      trackInternals(tracks).masterUrl = 'http://host/stream.mpd';
      const clock = () => 42;
      trackInternals(tracks).pipeline = pipeline({ lunaClock: () => clock });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      tracks.selectSubtitleTrack(0);

      expect(dashSubs.start).toHaveBeenCalledWith(
        video, 'http://host/stream.mpd', { name: 'Track 1', lang: 'l1' }, clock, undefined, expect.any(Function));
      expect(log.mock.calls.map(args => args.join(' '))).toContainEqual(expect.stringContaining(
        'event=subtitles.luna.start session=1 load=7 index=0 count=1 pick=user format=dash'));
      (dashSubs as { active: boolean }).active = true;
      vi.mocked(dashSubs.stop).mockClear();
      tracks.stopSelfRender();
      expect(dashSubs.stop).toHaveBeenCalled();
      log.mockRestore();
    });

    it.each(['stpp', 'wvtt'])(
      'routes DASH %s to the native compositor without self-rendering',
      () => {
      setup([{
        ...rendition('Track 1', 'l1'),
        dash: { kind: 'native' },
      }]);
      const nativeToggle = vi.fn();
      trackInternals(tracks).setNativeCC = nativeToggle;

      tracks.selectSubtitleTrack(0);

      expect(subs.start).not.toHaveBeenCalled();
      expect(dashSubs.start).not.toHaveBeenCalled();
      expect(nativeToggle).toHaveBeenCalledWith(true);
      expect(tracks.getSubtitleTracks()[0].active).toBe(true);
      },
    );

    it('exposes only the first native DASH rendition, which the compositor draws', () => {
      setup([
        {
          ...rendition('Track 1', 'l1'),
          dash: { kind: 'native' },
        },
        {
          ...rendition('Track 2', 'l2', { isDefault: true }),
          dash: { kind: 'native' },
        },
        {
          ...rendition('Track 3', 'l3'),
          dash: { kind: 'webvtt', url: 'http://host/sub.vtt' },
        },
      ]);

      expect(tracks.getSubtitleTracks().map(item => item.label))
        .toEqual(['Track 1', 'Track 3']);
    });

    it('does not restore a hidden native DASH rendition', () => {
      setup([
        {
          ...rendition('Track 1', 'l1', { isDefault: true }),
          dash: { kind: 'native' },
        },
        {
          ...rendition('Track 2', 'l2'),
          dash: { kind: 'native' },
        },
      ]);
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({
        off: false,
        name: 'Track 2',
        lang: 'l2',
      });
      const nativeToggle = vi.fn();
      trackInternals(tracks).setNativeCC = nativeToggle;

      applySelfRender();

      expect(nativeToggle).toHaveBeenCalledWith(false);
      expect(trackInternals(tracks).selfRenderIndex).toBe(-1);
    });

    it('does not reselect VOD subtitles when reapplying the native compositor', () => {
      setup([]);
      vod = vodRequest({ accountId: 'acc1', itemId: 'item1', title: 'Alpha', url: 'http://host/a' });
      const apply = vi.spyOn(
        tracks as unknown as { applyNativeSubtitleSelection(): void },
        'applyNativeSubtitleSelection',
      );

      tracks.reapplyNativeSubtitleCompositor();

      expect(apply).not.toHaveBeenCalled();
    });

    it('retries the native compositor after a Luna failure', () => {
      const userAgent = vi.spyOn(window.navigator, 'userAgent', 'get')
        .mockReturnValue('webOS');
      const requests: Array<{
        respond(response: unknown): void;
      }> = [];
      class FakePalmServiceBridge {
        onservicecallback: ((message: string) => void) | null = null;

        call(): void {
          requests.push({
            respond: (response) => {
              this.onservicecallback?.(JSON.stringify(response));
            },
          });
        }

        cancel(): void {
          this.onservicecallback = null;
        }
      }
      vi.stubGlobal('PalmServiceBridge', FakePalmServiceBridge);
      setup([{
        ...rendition('Track 1', 'l1'),
        dash: { kind: 'native' },
      }]);
      (video as HTMLVideoElement & { mediaId?: string }).mediaId = 'media1';

      tracks.selectSubtitleTrack(0);
      expect(trackInternals(tracks).ccEnabled).toBe(false);
      requests[0].respond({ returnValue: false, errorCode: 1 });
      tracks.reapplyNativeSubtitleCompositor();
      expect(requests).toHaveLength(2);
      requests[1].respond({ returnValue: true });
      expect(trackInternals(tracks).ccEnabled).toBe(true);

      userAgent.mockRestore();
      vi.unstubAllGlobals();
    });

    describe('compositor subtitles on Luna playback', () => {
      let requests: Array<{ uri: string; params: Record<string, unknown>; respond(response: unknown): void }>;
      let lunaMediaId: string;
      let userAgent: { mockRestore(): void };

      beforeEach(() => {
        userAgent = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('webOS');
        requests = [];
        class FakePalmServiceBridge {
          onservicecallback: ((message: string) => void) | null = null;

          call(uri: string, payload: string): void {
            requests.push({
              uri,
              params: JSON.parse(payload) as Record<string, unknown>,
              respond: (response) => this.onservicecallback?.(JSON.stringify(response)),
            });
          }

          cancel(): void {
            this.onservicecallback = null;
          }
        }
        vi.stubGlobal('PalmServiceBridge', FakePalmServiceBridge);
        lunaMediaId = '';
      });

      afterEach(() => {
        userAgent.mockRestore();
        vi.unstubAllGlobals();
      });

      const lunaSetup = (manifestSubtitles: unknown[], closedCaptions: unknown[] = []) => {
        setup(manifestSubtitles);
        (video as HTMLVideoElement & { mediaId?: string }).mediaId = 'placeholder1';
        trackInternals(tracks).manifestClosedCaptions = closedCaptions;
        trackInternals(tracks).pipeline = pipeline({
          isLunaActive: () => true,
          lunaClock: () => () => 42,
          lunaMediaId: () => lunaMediaId,
        });
      };

      it("toggles captions on Luna's own pipeline, not the placeholder's", () => {
        lunaSetup([], [{ name: 'CC 1', lang: '', instreamId: 'CC1', isDefault: false }]);

        expect(tracks.getSubtitleTracks()).toEqual([
          expect.objectContaining({ index: -2, label: 'CC 1 [CC]', active: false, available: true }),
        ]);
        // Not loaded yet: nothing goes to the placeholder meanwhile.
        tracks.selectSubtitleTrack(-2);
        expect(requests).toHaveLength(0);
        expect(StorageService.setSubtitlePref).toHaveBeenCalledWith(
          channelKey(CHANNEL), { off: false, cc: true, name: '', lang: '' });
        vi.mocked(StorageService.getSubtitlePref)
          .mockReturnValue({ off: false, cc: true, name: '', lang: '' });

        lunaMediaId = 'luna1';
        tracks.reapplyNativeSubtitleCompositor();
        expect(requests).toEqual([expect.objectContaining({
          uri: 'luna://com.webos.media/setSubtitleEnable',
          params: { mediaId: 'luna1', enable: true },
        })]);
        requests[0].respond({ returnValue: true });
        expect(tracks.getSubtitleTracks()[0].active).toBe(true);

        tracks.selectSubtitleTrack(-1);
        expect(requests[1].params).toEqual({ mediaId: 'luna1', enable: false });
        expect(requests.map(request => request.uri))
          .not.toContain('luna://com.webos.media/selectTrack');
      });

      it('shows a CC pick as on while setSubtitleEnable is pending', () => {
        lunaSetup([], [{ name: 'CC 1', lang: '', instreamId: 'CC1', isDefault: false }]);
        lunaMediaId = 'luna1';

        tracks.selectSubtitleTrack(-2);
        expect(tracks.getSubtitleTracks()[0].active).toBe(true);

        requests[0].respond({ returnValue: false, errorCode: 7 });
        expect(tracks.getSubtitleTracks()[0].active).toBe(false);
      });

      it('lists and enables CEA-708-only captions on Luna', () => {
        lunaSetup([], [{ name: 'Track 1', lang: 'l1', instreamId: 'SERVICE1', isDefault: false }]);
        lunaMediaId = 'luna1';

        expect(tracks.getSubtitleTracks()).toEqual([
          expect.objectContaining({ index: -2, available: true }),
        ]);
        tracks.selectSubtitleTrack(-2);

        expect(requests).toEqual([expect.objectContaining({
          uri: 'luna://com.webos.media/setSubtitleEnable',
          params: { mediaId: 'luna1', enable: true },
        })]);
      });

      it('lists a DASH compositor rendition on Luna and enables it there', () => {
        lunaSetup([
          { ...rendition('Track 1', 'l1'), dash: { kind: 'native' } },
          { ...rendition('Track 2', 'l2'), dash: { kind: 'webvtt', url: 'http://host/sub.vtt' } },
        ]);
        lunaMediaId = 'luna1';

        expect(tracks.getSubtitleTracks().map(item => item.label)).toEqual(['Track 1', 'Track 2']);
        tracks.selectSubtitleTrack(0);

        expect(dashSubs.start).not.toHaveBeenCalled();
        expect(requests).toEqual([expect.objectContaining({
          params: { mediaId: 'luna1', enable: true },
        })]);
      });

      it('re-enables on a replaced Luna pipeline and ignores the stale answer', () => {
        lunaSetup([{ ...rendition('Track 1', 'l1'), dash: { kind: 'native' } }]);
        lunaMediaId = 'luna1';
        tracks.selectSubtitleTrack(0);
        expect(requests[0].params).toEqual({ mediaId: 'luna1', enable: true });

        lunaMediaId = 'luna2';
        tracks.reapplyNativeSubtitleCompositor();
        requests[0].respond({ returnValue: true });
        expect(requests).toHaveLength(2);
        expect(requests[1].params).toEqual({ mediaId: 'luna2', enable: true });
        expect(trackInternals(tracks).ccEnabled).toBe(false);
        requests[1].respond({ returnValue: true });
        expect(trackInternals(tracks).ccEnabled).toBe(true);

        // Already on for luna2: no repeat call.
        tracks.reapplyNativeSubtitleCompositor();
        expect(requests).toHaveLength(2);
        expect(requests.map(request => request.params.mediaId)).not.toContain('placeholder1');
      });

      it('reports a refused Luna compositor toggle', () => {
        lunaSetup([{ ...rendition('Track 1', 'l1'), dash: { kind: 'native' } }]);
        lunaMediaId = 'luna1';
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        tracks.selectSubtitleTrack(0);
        requests[0].respond({ returnValue: false, errorCode: 7 });

        expect(warn.mock.calls.map(args => args.join(' '))).toContainEqual(expect.stringContaining(
          'event=subtitles.luna.compositor.failed session=1 load=7 enable=true code=7'));
        warn.mockRestore();
      });

      it('stops re-asking a pipeline that refused, and resets the menu', () => {
        lunaSetup([{ ...rendition('Track 1', 'l1'), dash: { kind: 'native' } }]);
        lunaMediaId = 'luna1';
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const onChanged = vi.fn();
        (trackInternals(tracks).options as { onChanged?: () => void }).onChanged = onChanged;

        tracks.selectSubtitleTrack(0);
        expect(onChanged).not.toHaveBeenCalled();
        requests[0].respond({ returnValue: false, errorCode: 7 });
        // An open menu re-reads the pick.
        expect(onChanged).toHaveBeenCalledTimes(1);
        tracks.reapplyNativeSubtitleCompositor();
        tracks.reapplyNativeSubtitleCompositor();

        expect(requests).toHaveLength(1);
        expect(warn.mock.calls.filter(args => args.join(' ')
          .includes('event=subtitles.luna.compositor.failed'))).toHaveLength(1);
        expect(tracks.getSubtitleTracks()).toEqual([
          expect.objectContaining({ index: 0, active: false, available: false }),
        ]);
        warn.mockRestore();
      });

      it('ignores a refusal from the Luna pipeline after falling back to native', () => {
        lunaSetup([{ ...rendition('Track 1', 'l1'), dash: { kind: 'native' } }]);
        lunaMediaId = 'luna1';
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        tracks.selectSubtitleTrack(0);

        tracks.stopSelfRender();
        trackInternals(tracks).pipeline = pipeline({ isLunaActive: () => false });
        (video as HTMLVideoElement & { mediaId?: string }).mediaId = '';
        tracks.selectSubtitleTrack(0);
        requests[0].respond({ returnValue: false, errorCode: 7 });

        expect(tracks.getSubtitleTracks()).toEqual([
          expect.objectContaining({ index: 0, active: true, available: true }),
        ]);
        warn.mockRestore();
      });

      it('keeps a refused pipeline unasked after a click on a grayed row', () => {
        lunaSetup([rendition('Track 1', 'l1')],
          [{ name: 'Track 2', lang: 'l2', instreamId: 'CC1', isDefault: false }]);
        vi.mocked(StorageService.getSubtitlePref)
          .mockReturnValue({ off: false, cc: true, name: '', lang: '' });
        lunaMediaId = 'luna1';
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        tracks.reapplyNativeSubtitleCompositor();
        requests[0].respond({ returnValue: false, errorCode: 7 });
        (trackInternals(tracks).unavailableSubs as Set<number>).add(0);
        tracks.selectSubtitleTrack(0);
        tracks.reapplyNativeSubtitleCompositor();

        expect(requests).toHaveLength(1);
        warn.mockRestore();
      });

      it('retries a refused caption toggle only on a user pick or a new pipeline', () => {
        lunaSetup([], [{ name: 'Track 1', lang: 'l1', instreamId: 'CC1', isDefault: false }]);
        vi.mocked(StorageService.getSubtitlePref)
          .mockReturnValue({ off: false, cc: true, name: '', lang: '' });
        lunaMediaId = 'luna1';
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        tracks.reapplyNativeSubtitleCompositor();
        requests[0].respond({ returnValue: false, errorCode: 7 });
        tracks.reapplyNativeSubtitleCompositor();
        expect(requests).toHaveLength(1);
        expect(tracks.getSubtitleTracks()[0].active).toBe(false);

        tracks.selectSubtitleTrack(-2);
        expect(requests).toHaveLength(2);
        requests[1].respond({ returnValue: false, errorCode: 7 });

        lunaMediaId = 'luna2';
        tracks.reapplyNativeSubtitleCompositor();
        expect(requests).toHaveLength(3);
        expect(requests[2].params).toEqual({ mediaId: 'luna2', enable: true });
        warn.mockRestore();
      });
    });

    it("self-renders on Luna's clock and reports one unavailable event per load", () => {
      setup([rendition('Track 1', 'l1')]);
      const clock = () => 42;
      trackInternals(tracks).pipeline = pipeline({ lunaClock: () => clock });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      tracks.selectSubtitleTrack(0);
      expect(subs.start).toHaveBeenCalledWith(
        video,
        'http://host/master.m3u8',
        { name: 'Track 1', lang: 'l1' },
        expect.objectContaining({ clock, onUnavailable: expect.any(Function) }),
      );
      const { onUnavailable } = subs.start.mock.calls[0][3] as { onUnavailable(reason: string): void };
      onUnavailable('network');
      onUnavailable('segment_http_404');
      const events = () => log.mock.calls.map(args => args.join(' '))
        .filter(line => line.includes('event=subtitles.luna.unavailable'));
      expect(events()).toEqual([
        expect.stringContaining('event=subtitles.luna.unavailable session=1 load=7 stage=render reason=network'),
      ]);
      expect(tracks.getSubtitleTracks()).toEqual([expect.objectContaining({ active: true, available: true })]);

      // A permanent reason still lands after a transient one, once.
      onUnavailable('no_pdt');
      onUnavailable('http_404');
      expect(events()).toEqual([
        expect.stringContaining('reason=network'),
        expect.stringContaining('event=subtitles.luna.unavailable session=1 load=7 stage=render reason=no_pdt'),
      ]);
      expect(tracks.getSubtitleTracks()).toEqual([expect.objectContaining({ active: false, available: false })]);

      tracks.resetForLoad();
      onUnavailable('network');
      expect(events()).toHaveLength(3);
      log.mockRestore();
    });

    it.each(['http_403', 'no_pdt', 'fmp4', 'encrypted', 'no_rendition'])(
      'moves the checkmark to Off when Luna can never render it (%s)',
      reason => {
        setup([rendition('Track 1', 'l1'), rendition('Track 2', 'l2')]);
        trackInternals(tracks).pipeline = pipeline({ lunaClock: () => () => 42 });
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const savePref = vi.spyOn(StorageService, 'setSubtitlePref');
        tracks.selectSubtitleTrack(0);
        savePref.mockClear();

        const { onUnavailable } = subs.start.mock.calls[0][3] as { onUnavailable(reason: string): void };
        onUnavailable(reason);

        const options = tracks.getSubtitleTracks();
        expect(options.map(item => item.active)).toEqual([false, false]);
        expect(options.map(item => item.available)).toEqual([false, true]);
        expect(savePref).not.toHaveBeenCalled();
        expect(log.mock.calls.map(args => args.join(' ')).join('\n')).toContain(
          `event=subtitles.luna.reset session=1 load=7 index=0 reason=${reason}`);
        savePref.mockRestore();
        log.mockRestore();
      },
    );

    it('keeps a Luna rendition checked after a transient failure', () => {
      setup([rendition('Track 1', 'l1')]);
      trackInternals(tracks).pipeline = pipeline({ lunaClock: () => () => 42 });
      vi.spyOn(console, 'log').mockImplementation(() => {});
      tracks.selectSubtitleTrack(0);

      const { onUnavailable } = subs.start.mock.calls[0][3] as { onUnavailable(reason: string): void };
      onUnavailable('network');
      onUnavailable('segment_http_404');

      expect(tracks.getSubtitleTracks()).toEqual([expect.objectContaining({ active: true, available: true })]);
      vi.restoreAllMocks();
    });

    it('stops self-rendering when playback switches path mid-load', () => {
      setup([rendition('Track 1', 'l1')], 0);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      tracks.stopSelfRender();

      expect(subs.stop).toHaveBeenCalled();
      expect(tracks.getSubtitleTracks()).toEqual([expect.objectContaining({ active: false })]);
      expect(log.mock.calls.map(args => args.join(' ')).join('\n')).toContain(
        'event=subtitles.self_render.stopped session=1 load=7 reason=path_change');
      log.mockRestore();
    });

    it('logs the Luna self-render start with the pick source', () => {
      setup([rendition('Track 1', 'l1'), rendition('Track 2', 'l2')]);
      trackInternals(tracks).pipeline = pipeline({ lunaClock: () => () => 42 });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      tracks.selectSubtitleTrack(1);

      expect(log.mock.calls.map(args => args.join(' ')).join('\n')).toContain(
        'event=subtitles.luna.start session=1 load=7 index=1 count=2 pick=user format=hls');
      log.mockRestore();
    });

    it('logs Luna subtitle anchoring and a silent clock once each', () => {
      setup([rendition('Track 1', 'l1')]);
      trackInternals(tracks).pipeline = pipeline({ lunaClock: () => () => 42 });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      tracks.selectSubtitleTrack(0);
      const { onAnchor, onClockWait } = subs.start.mock.calls[0][3] as {
        onAnchor(src: string, holdBackS: number): void;
        onClockWait(waitedMs: number): void;
      };

      onAnchor('clock-edge', 4);
      onClockWait(10000);

      expect(log.mock.calls.map(args => args.join(' ')).join('\n')).toContain(
        'event=subtitles.luna.anchor session=1 load=7 src=clock-edge holdBackS=4');
      expect(warn.mock.calls.map(args => args.join(' ')).join('\n')).toContain(
        'event=subtitles.luna.clock.waiting session=1 load=7 waitedMs=10000');
      log.mockRestore();
      warn.mockRestore();
    });

    it('lists the manifest renditions with the self-rendered one active and all selectable', () => {
      setup([rendition('Track 1', 'l1'), rendition('Track 2', 'l2')], 1);
      const options = tracks.getSubtitleTracks();
      expect(options.map((item) => item.label)).toEqual(['Track 1', 'Track 2']);
      expect(options.map((item) => item.active)).toEqual([false, true]);
      expect(options.every((item) => item.available)).toBe(true);
    });
  });

  describe('VOD audio/subtitle track selection (native, in-container)', () => {
    // Plain arrays satisfy the length + indexed reads/writes PlayerTracks does on
    // audioTracks / textTracks, so they stand in for the native track lists.
    const nativeAudioTrack = (
      enabled: boolean,
      over: { label?: string; language?: string } = {},
    ) => ({
      label: over.label ?? '',
      language: over.language ?? '',
      enabled,
    });
    const nativeTextTrack = (
      mode: TextTrackMode,
      over: { kind?: string; label?: string; language?: string } = {},
    ) => ({
      kind: over.kind ?? 'subtitles',
      label: over.label ?? '',
      language: over.language ?? '',
      mode,
    });

    const setup = (opts: { audio?: unknown[]; text?: unknown[] } = {}) => {
      vod = {
        accountId: 'x1',
        itemId: '10',
        kind: 'vod',
        title: 'Video 1',
        poster: '',
        url: 'http://host/movie.mkv',
        resumeSecs: 0,
        subtitles: [],
        onBack: vi.fn(),
      };
      channel = null;
      video = {
        audioTracks: opts.audio,
        textTracks: opts.text,
      } as unknown as HTMLVideoElement;
    };

    it('lists subtitle tracks from the native textTracks with the showing one active', () => {
      setup({ text: [
        nativeTextTrack('disabled', { label: 'Track 1', language: 'l1' }),
        nativeTextTrack('showing', { label: 'Track 2', language: 'l2' }),
      ] });
      const options = tracks.getSubtitleTracks();
      expect(options.map((item) => item.label)).toEqual(['Track 1', 'Track 2']);
      expect(options.map((item) => item.active)).toEqual([false, true]);
      expect(options.every((item) => item.available)).toBe(true);
    });

    it('selecting a subtitle shows that textTrack, disables the others, and remembers it', () => {
      const text = [
        nativeTextTrack('disabled', { label: 'Track 1' }),
        nativeTextTrack('disabled', { label: 'Track 2' }),
      ];
      setup({ text });
      tracks.selectSubtitleTrack(1);
      expect(text.map((item) => item.mode)).toEqual(['disabled', 'showing']);
      expect(StorageService.setSubtitlePref).toHaveBeenCalledWith(
        'vod:x1:vod:10',
        { off: false, name: 'Track 2', lang: '' },
      );
    });

    it('selecting Off disables every native textTrack and remembers off', () => {
      const text = [
        nativeTextTrack('showing', { label: 'Track 1' }),
        nativeTextTrack('disabled', { label: 'Track 2' }),
      ];
      setup({ text });
      tracks.selectSubtitleTrack(-1);
      expect(text.map((item) => item.mode)).toEqual(['disabled', 'disabled']);
      expect(StorageService.setSubtitlePref).toHaveBeenCalledWith(
        'vod:x1:vod:10',
        { off: true, name: '', lang: '' },
      );
    });

    it('routes a sidecar pick to the reusable VOD renderer', () => {
      setup();
      const vodSubs = {
        attach: vi.fn(),
        show: vi.fn(),
        hide: vi.fn(),
        clear: vi.fn(),
        setOffset: vi.fn(),
        owns: vi.fn(() => false),
        sourceOf: vi.fn(() => -1),
        activeIndex: -1,
      };
      const internals = trackInternals(tracks);
      internals.vodSubs = vodSubs;
      internals.vodTextSidecars = [{
        id: '1',
        name: 'Track 1',
        lang: 'l1',
        url: 'http://host/a.srt',
      }];

      tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE);

      expect(vodSubs.show).toHaveBeenCalledWith(0);
      expect(vodSubs.hide).not.toHaveBeenCalled();
    });

    it('hides the live self-renderer tracks from the VOD picker', () => {
      const timeline = nativeTextTrack('hidden', { label: 'Subtitles' });
      const display = nativeTextTrack('showing', { label: 'Subtitles' });
      setup({ text: [nativeTextTrack('disabled', { label: 'Track 1' }), timeline, display] });
      trackInternals(tracks).subs = {
        owns: vi.fn((track: unknown) => track === timeline || track === display),
        stop: vi.fn(),
      };

      expect(tracks.getSubtitleTracks().map(item => item.label)).toEqual(['Track 1']);
    });

    it('lists a sidecar once and hides its renderer track from the picker', () => {
      const renderer = nativeTextTrack('showing', { label: 'Renderer' });
      setup({ text: [renderer] });
      const internals = trackInternals(tracks);
      internals.vodTextSidecars = [{
        id: '1',
        name: 'Track 1',
        lang: 'l1',
        url: 'http://host/a.srt',
      }];
      internals.vodSubs = {
        activeIndex: 0,
        owns: vi.fn((track: TextTrack) => track === renderer),
        sourceOf: vi.fn(() => -1),
      };

      expect(tracks.getSubtitleTracks()).toEqual([{
        index: VOD_SUBTITLE_BASE,
        label: 'Track 1',
        active: true,
        available: true,
      }]);
    });

    it('uses the generic subtitle label for an unnamed sidecar', () => {
      setup();
      const internals = trackInternals(tracks);
      internals.vodTextSidecars = [{
        id: '1',
        name: '',
        lang: '',
        url: 'http://host/a.srt',
      }];
      internals.vodSubs = {
        activeIndex: -1,
        owns: vi.fn(() => false),
        sourceOf: vi.fn(() => -1),
      };

      expect(tracks.getSubtitleTracks()[0].label).toBe('Subtitles');
    });

    it('uses the language as the label when a sidecar has no name', () => {
      setup();
      const internals = trackInternals(tracks);
      internals.vodTextSidecars = [{
        id: '1',
        name: '',
        lang: 'l1',
        url: 'http://host/a.srt',
      }];
      internals.vodSubs = {
        activeIndex: -1,
        owns: vi.fn(() => false),
        sourceOf: vi.fn(() => -1),
      };

      expect(tracks.getSubtitleTracks()[0].label).toBe('l1');
    });

    it('hides the sidecar renderer before selecting a native track', () => {
      const text = [nativeTextTrack('disabled', { label: 'Track 1' })];
      setup({ text });
      const vodSubs = {
        activeIndex: 0,
        hide: vi.fn(),
        owns: vi.fn(() => false),
        setOffset: vi.fn(),
      };
      trackInternals(tracks).vodSubs = vodSubs;

      tracks.selectSubtitleTrack(0);

      expect(vodSubs.hide).toHaveBeenCalled();
      expect(text[0].mode).toBe('showing');
    });

    it('ignores addtrack reapplication while a sidecar is active', () => {
      const text = [nativeTextTrack('disabled', { label: 'Renderer' })];
      setup({ text });
      const vodSubs = {
        activeIndex: 0,
        hide: vi.fn(),
        owns: vi.fn(() => true),
        setOffset: vi.fn(),
      };
      trackInternals(tracks).vodSubs = vodSubs;
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({
        off: false,
        name: 'Track 1',
        lang: 'l1',
      });

      tracks.applyNativeSubtitleSelection();

      expect(vodSubs.hide).not.toHaveBeenCalled();
      expect(text[0].mode).toBe('disabled');
    });

    it('hides the sidecar renderer when subtitles are turned off', () => {
      const text = [nativeTextTrack('showing', { label: 'Track 1' })];
      setup({ text });
      const vodSubs = {
        attach: vi.fn(),
        show: vi.fn(),
        hide: vi.fn(),
        clear: vi.fn(),
        setOffset: vi.fn(),
        owns: vi.fn(() => false),
        activeIndex: -1,
      };
      trackInternals(tracks).vodSubs = vodSubs;
      tracks.selectSubtitleTrack(-1);
      expect(vodSubs.hide).toHaveBeenCalled();
      expect(vodSubs.show).not.toHaveBeenCalled();
    });

    it('re-applies a saved subtitle pick when tracks arrive', () => {
      const text = [
        nativeTextTrack('disabled', { label: 'Track 1', language: 'l1' }),
        nativeTextTrack('disabled', { label: 'Track 2', language: 'l2' }),
      ];
      setup({ text });
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({
        off: false,
        name: 'Track 2',
        lang: 'l2',
      });
      tracks.applyNativeSubtitleSelection();
      expect(text.map((item) => item.mode)).toEqual(['disabled', 'showing']);
    });

    it('leaves subtitles off by default when there is no saved pick', () => {
      const text = [
        nativeTextTrack('showing', { label: 'Track 1' }), // pipeline auto-enabled one
      ];
      setup({ text });
      tracks.applyNativeSubtitleSelection();
      expect(text.map((item) => item.mode)).toEqual(['disabled']);
    });

    it('remembers the audio pick under the VOD key and switches the native track', () => {
      const audio = [
        nativeAudioTrack(true, { label: 'Track 1', language: 'l1' }),
        nativeAudioTrack(false, { label: 'Track 2', language: 'l2' }),
      ];
      setup({ audio });
      tracks.selectAudioTrack(1);
      expect(audio.map((item) => item.enabled)).toEqual([false, true]);
      expect(StorageService.setAudioPref).toHaveBeenCalledWith(
        'vod:x1:vod:10',
        { name: 'Track 2', lang: 'l2' },
      );
    });

    it('re-applies the saved audio pick when tracks arrive', () => {
      const audio = [
        nativeAudioTrack(true, { label: 'Track 1', language: 'l1' }),
        nativeAudioTrack(false, { label: 'Track 2', language: 'l2' }),
      ];
      setup({ audio });
      vi.mocked(StorageService.getAudioPref).mockReturnValue({
        name: 'Track 2',
        lang: 'l2',
      });
      tracks.applyNativeAudioSelection();
      expect(audio.map((item) => item.enabled)).toEqual([false, true]);
    });

    it('reads live preferences with the stable channel key', () => {
      const audio = [
        nativeAudioTrack(true, { label: 'Track 1', language: 'l1' }),
        nativeAudioTrack(false, { label: 'Track 2', language: 'l2' }),
      ];
      setup({ audio });
      const live = { ...CHANNEL, url: 'http://host/play?stid=1&key=A' };
      vod = null;
      channel = live;

      tracks.applyNativeAudioSelection();

      expect(StorageService.getAudioPref)
        .toHaveBeenCalledWith(channelKey(live));
    });

    it('reports the offset row available and clamps/persists/shifts on setSubtitleOffset', () => {
      const cue = { startTime: 5, endTime: 7 };
      const text = [
        nativeTextTrack('showing', { label: 'Track 1' }),
      ] as Array<Record<string, unknown>>;
      text[0].cues = [cue];
      setup({ text });
      expect(tracks.subtitleOffsetState()).toEqual({
        available: true,
        label: '0.00 s',
      });
      tracks.setSubtitleOffset(0.3); // clamps to 0.25
      expect(StorageService.setSubtitleOffset)
        .toHaveBeenCalledWith('vod:x1:vod:10', 0.25);
      expect(cue).toEqual({ startTime: 5.25, endTime: 7.25 });
      expect(tracks.subtitleOffsetState().label).toBe('+0.25 s');
    });

    it('reports the offset row unavailable when no subtitle is showing', () => {
      setup({ text: [nativeTextTrack('disabled', { label: 'Track 1' })] });
      expect(tracks.subtitleOffsetState().available).toBe(false);
    });
  });

  describe('VOD ASS sidecar subtitles', () => {
    // ASS/SSA sidecars can't render as native <track>s, so they join the one
    // picker as synthetic options at ASS_SUBTITLE_BASE + i and route to a fake
    // assjs overlay controller. Native textTracks (in-container / SRT/WebVTT) are
    // plain arrays as in the in-container suite above.
    const nativeTextTrack = (
      mode: TextTrackMode,
      over: { kind?: string; label?: string; language?: string } = {},
    ) => ({
      kind: over.kind ?? 'subtitles',
      label: over.label ?? '',
      language: over.language ?? '',
      mode,
    });
    const assSidecar = (
      over: { id?: string; name?: string; lang?: string; url?: string } = {},
    ) => ({
      id: over.id ?? '1',
      name: over.name ?? 'ASS 1',
      lang: over.lang ?? 'l1',
      url: over.url ?? 'http://host/a.ass',
    });

    let assSubs: {
      attach: ReturnType<typeof vi.fn>;
      show: ReturnType<typeof vi.fn>;
      hide: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
      setOffset: ReturnType<typeof vi.fn>;
      isShowing: ReturnType<typeof vi.fn>;
    };
    const setup = (opts: { text?: unknown[]; ass?: unknown[] } = {}) => {
      assSubs = {
        attach: vi.fn(),
        show: vi.fn(),
        hide: vi.fn(),
        destroy: vi.fn(),
        setOffset: vi.fn(),
        isShowing: vi.fn(() => false),
      };
      vod = {
        accountId: 'x1',
        itemId: '10',
        kind: 'vod',
        title: 'Video 1',
        poster: '',
        url: 'http://host/movie.mkv',
        resumeSecs: 0,
        subtitles: [],
        onBack: vi.fn(),
      };
      channel = null;
      video = {
        textTracks: opts.text ?? [],
      } as unknown as HTMLVideoElement;
      const internals = trackInternals(tracks);
      internals.vodAssSidecars = opts.ass ?? [];
      internals.assSubs = assSubs;
      internals.activeAssIndex = -1;
    };

    it.each([
      { saved: 'ASS 1', expected: ASS_SUBTITLE_BASE },
      { saved: 'Track 2', expected: 0 },
    ])('only replaces restored ASS for a better native match (saved $saved)', ({ saved, expected }) => {
      const text: ReturnType<typeof nativeTextTrack>[] = [];
      setup({ text, ass: [assSidecar()] });
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: saved, lang: 'l1' });
      tracks.applyNativeSubtitleSelection();
      expect(assSubs.show).toHaveBeenCalledWith(0);

      text.push(nativeTextTrack('showing', { label: saved, language: 'l1' }));
      tracks.applyNativeSubtitleSelection();

      expect(tracks.getSubtitleTracks().filter(item => item.active).map(item => item.index)).toEqual([expected]);
      expect(assSubs.show).toHaveBeenCalledTimes(1);
      expect(assSubs.hide).toHaveBeenCalledTimes(expected === 0 ? 1 : 0);
    });

    it('keeps a manual ASS pick when a matching native track appears', () => {
      const text: ReturnType<typeof nativeTextTrack>[] = [];
      setup({ text, ass: [assSidecar()] });
      tracks.selectSubtitleTrack(ASS_SUBTITLE_BASE);
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'ASS 1', lang: 'l1' });
      text.push(nativeTextTrack('showing', { label: 'ASS 1', language: 'l1' }));
      tracks.applyNativeSubtitleSelection();
      expect(text[0].mode).toBe('disabled');
      expect(assSubs.hide).not.toHaveBeenCalled();
      expect(assSubs.show).toHaveBeenCalledTimes(1);
    });

    it('lists ASS sidecars in the picker after the native tracks', () => {
      setup({
        text: [nativeTextTrack('disabled', { label: 'Track 1' })],
        ass: [assSidecar({ name: 'ASS 1' })],
      });
      const options = tracks.getSubtitleTracks();
      expect(options.map((item) => item.label)).toEqual(['Track 1', 'ASS 1']);
      expect(options.map((item) => item.index)).toEqual([0, ASS_SUBTITLE_BASE]);
      expect(options.every((item) => item.available)).toBe(true);
    });

    it('selecting an ASS sidecar shows it, disables native tracks, and remembers the pick', () => {
      const text = [nativeTextTrack('showing', { label: 'Track 1' })];
      const ass = [assSidecar({ name: 'ASS 1', lang: 'l1' })];
      setup({ text, ass });
      tracks.selectSubtitleTrack(ASS_SUBTITLE_BASE);
      expect(assSubs.show).toHaveBeenCalledWith(0);
      expect(text[0].mode).toBe('disabled');
      expect(assSubs.hide).not.toHaveBeenCalled();
      expect(StorageService.setSubtitlePref).toHaveBeenCalledWith(
        'vod:x1:vod:10',
        { off: false, name: 'ASS 1', lang: 'l1' },
      );
    });

    it('marks the shown ASS sidecar active in the picker', () => {
      setup({ text: [], ass: [assSidecar({ name: 'ASS 1' })] });
      tracks.selectSubtitleTrack(ASS_SUBTITLE_BASE);
      const option = tracks.getSubtitleTracks()
        .find((item) => item.index === ASS_SUBTITLE_BASE);
      expect(option?.active).toBe(true);
    });

    it('selecting a native track hides the ASS overlay', () => {
      const text = [nativeTextTrack('disabled', { label: 'Track 1' })];
      setup({ text, ass: [assSidecar()] });
      tracks.selectSubtitleTrack(0);
      expect(assSubs.hide).toHaveBeenCalled();
      expect(assSubs.show).not.toHaveBeenCalled();
      expect(text[0].mode).toBe('showing');
    });

    it('selecting Off hides the ASS overlay', () => {
      setup({ text: [], ass: [assSidecar()] });
      tracks.selectSubtitleTrack(-1);
      expect(assSubs.hide).toHaveBeenCalled();
    });

    it('re-applies a saved ASS pick when tracks arrive', () => {
      const ass = [assSidecar({ name: 'ASS 1', lang: 'l1' })];
      setup({ text: [], ass });
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({
        off: false,
        name: 'ASS 1',
        lang: 'l1',
      });
      tracks.applyNativeSubtitleSelection();
      expect(assSubs.show).toHaveBeenCalledWith(0);
    });

    it('exposes an ASS sidecar as a selectable picker option at base + 0', () => {
      setup({
        ass: [{
          id: 'ass1',
          name: 'Track 1',
          lang: 'l1',
          url: 'http://host/a.ass',
          text: '',
        }],
      });
      expect(tracks.getSubtitleTracks()
        .some((item) => item.index === ASS_SUBTITLE_BASE)).toBe(true);
    });

    it('closeSubtitleSearch dismisses an open overlay (called on every view change)', async () => {
      subtitleSearchServiceMock.setAvailable(true);
      const host = document.createElement('div');
      host.id = 'subtitle-search';
      document.body.appendChild(host);
      vod = {
        accountId: 'a',
        kind: 'vod',
        itemId: 'm1',
        title: 'Video 1',
        url: 'http://host/m',
        poster: '',
        resumeSecs: 0,
        onBack: vi.fn(),
        searchMeta: {},
        subtitles: [],
      };
      subtitleSearchServiceMock.search.mockResolvedValueOnce([{
        providerId: 'subdl',
        id: '1',
        language: 'l1',
        releaseName: 'Track 1',
        fileName: 'a.srt',
        format: 'srt',
        hearingImpaired: false,
        downloads: 0,
      }]);

      await (
        tracks as unknown as {
          runSubtitleSearch(query: string | null): Promise<void>;
        }
      ).runSubtitleSearch(null);
      const overlay = trackInternals(tracks).subsOverlay as { visible: boolean };
      expect(overlay.visible).toBe(true);
      tracks.closeSubtitleSearch();
      expect(overlay.visible).toBe(false);
      expect(host.classList.contains('hidden')).toBe(true);
      host.remove();
    });

    it('runs a manual query that overrides the structured search keys', async () => {
      subtitleSearchServiceMock.setAvailable(true);
      const host = document.createElement('div');
      host.id = 'subtitle-search';
      document.body.appendChild(host);
      subtitleSearchServiceMock.search.mockResolvedValueOnce([]);
      vod = {
        accountId: 'a',
        kind: 'vod',
        itemId: 'm1',
        title: 'Video 1',
        url: 'http://host/m',
        poster: '',
        resumeSecs: 0,
        onBack: vi.fn(),
        searchMeta: { imdbId: '123', year: 2020 },
        subtitles: [],
      };

      await (
        tracks as unknown as {
          runSubtitleSearch(query: string | null): Promise<void>;
        }
      ).runSubtitleSearch('Manual Query');
      expect(subtitleSearchServiceMock.search).toHaveBeenCalledWith(
        expect.objectContaining({ manualQuery: 'Manual Query' }),
      );
      host.remove();
    });

    describe('search keys', () => {
      let host: HTMLElement;
      const run = (query: string | null): Promise<void> => (
        tracks as unknown as { runSubtitleSearch(query: string | null): Promise<void> }
      ).runSubtitleSearch(query);
      const result = {
        providerId: 'subdl' as const,
        id: '1',
        language: 'l1',
        releaseName: 'Track 1',
        fileName: 'a.srt',
        format: 'srt' as const,
        hearingImpaired: false,
        downloads: 0,
      };
      const lines = (): string => vi.mocked(console.log).mock.calls.concat(vi.mocked(console.warn).mock.calls)
        .map(args => args.join(' ')).join('\n');

      beforeEach(() => {
        subtitleSearchServiceMock.setAvailable(true);
        host = document.createElement('div');
        host.id = 'subtitle-search';
        document.body.appendChild(host);
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        suggestSearchTitle.mockReset();
      });

      afterEach(() => {
        host.remove();
        vi.mocked(LlmService.isReady).mockReturnValue(false);
      });

      it('searches a movie by its tidied name and an episode by its series', async () => {
        subtitleSearchServiceMock.search.mockResolvedValue([result]);
        vod = vodRequest({ title: '|EN| Alpha (2019) 4K' });
        await run(null);
        expect(subtitleSearchServiceMock.search).toHaveBeenLastCalledWith(
          expect.objectContaining({ type: 'movie', title: 'Alpha', year: 2019 }));

        vod = vodRequest({
          kind: 'episode',
          title: 'Bravo — S1E2 — Charlie',
          searchMeta: { season: 1, episode: 2, imdbId: '9' },
          watchlistOwner: { kind: 'series', itemId: 's1', name: '[FR] Bravo', poster: '' },
        });
        await run(null);
        expect(subtitleSearchServiceMock.search).toHaveBeenLastCalledWith(
          expect.objectContaining({ type: 'episode', title: 'Bravo', imdbId: '9', season: 1, episode: 2 }));

        vod = vodRequest({ kind: 'episode', title: 'Delta — S3E4', searchMeta: { season: 3, episode: 4 } });
        await run(null);
        expect(subtitleSearchServiceMock.search).toHaveBeenLastCalledWith(
          expect.objectContaining({ title: 'Delta', season: 3, episode: 4 }));
        expect(suggestSearchTitle).not.toHaveBeenCalled();
      });

      it('asks the AI model for a title when nothing is found, then for the original title', async () => {
        vi.mocked(LlmService.isReady).mockReturnValue(true);
        subtitleSearchServiceMock.search
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([result]);
        suggestSearchTitle.mockResolvedValue({ title: 'Alpha', year: 2019, season: 0, episode: 0, originalTitle: 'Bravo' });
        vod = vodRequest({ title: 'EN - Alpha Remastered Edition', searchMeta: { imdbId: '9' } });

        await run(null);

        expect(suggestSearchTitle).toHaveBeenCalledWith('EN - Alpha Remastered Edition', 'movie', expect.any(AbortSignal));
        const calls = subtitleSearchServiceMock.search.mock.calls.map(call => call[0] as { title: string; imdbId?: string; year?: number });
        expect(calls.map(call => [call.title, call.imdbId, call.year])).toEqual([
          ['Alpha Remastered Edition', '9', undefined],
          ['Alpha', undefined, 2019],
          ['Bravo', undefined, 2019],
        ]);
        expect(host.querySelector<HTMLInputElement>('input')?.value).toBe('Bravo');
        expect(lines()).toMatch(/event=subtitle\.search\.ai_title outcome=found_original results=1/);
      });

      it('only asks AI about the locked title attached for playback, not a queued title', async () => {
        vi.mocked(LlmService.isReady).mockReturnValue(true);
        const protects = vi.spyOn(ParentalControlService, 'protects').mockReturnValue(true);
        subtitleSearchServiceMock.search.mockResolvedValue([]);
        suggestSearchTitle.mockResolvedValue(null);
        vod = vodRequest({ title: 'Alpha' });
        tracks.attachVod(vod);
        await run(null);
        expect(suggestSearchTitle).toHaveBeenCalledTimes(1);
        vod = vodRequest({ title: 'Bravo' });
        await run(null);
        protects.mockRestore();
        expect(suggestSearchTitle).toHaveBeenCalledTimes(1);
      });

      it('searches by the cleaned title alone when ids found nothing, even if the AI agrees', async () => {
        vi.mocked(LlmService.isReady).mockReturnValue(true);
        subtitleSearchServiceMock.search.mockResolvedValueOnce([]).mockResolvedValueOnce([result]);
        suggestSearchTitle.mockResolvedValue({ title: 'Alpha', year: 0, season: 0, episode: 0, originalTitle: '' });
        vod = vodRequest({ title: '|EN| Alpha', searchMeta: { tmdbId: '7' } });

        await run(null);

        expect(subtitleSearchServiceMock.search).toHaveBeenLastCalledWith(
          expect.objectContaining({ title: 'Alpha', tmdbId: undefined }));
        expect(lines()).toMatch(/outcome=found_title results=1/);
      });

      it('asks with the series name for an episode, and records an empty or useless answer', async () => {
        vi.mocked(LlmService.isReady).mockReturnValue(true);
        subtitleSearchServiceMock.search.mockResolvedValue([]);
        suggestSearchTitle.mockResolvedValueOnce(null);
        vod = vodRequest({ kind: 'episode', title: 'Bravo — S1E2', searchMeta: { season: 1, episode: 2 } });

        await run(null);
        expect(suggestSearchTitle).toHaveBeenCalledWith('Bravo', 'episode', expect.any(AbortSignal));
        expect(lines()).toMatch(/outcome=empty results=0/);

        suggestSearchTitle.mockResolvedValueOnce({ title: 'Charlie', year: 0, season: 0, episode: 0, originalTitle: '' });
        await run(null);
        expect(lines()).toMatch(/outcome=none results=0/);
      });

      it('leaves a newer typed search and a closed overlay alone when the AI answers late', async () => {
        vi.mocked(LlmService.isReady).mockReturnValue(true);
        let answer: (value: unknown) => void = () => {};
        suggestSearchTitle.mockImplementation((_name: string, _type: string, signal: AbortSignal) => new Promise((resolve) => {
          answer = resolve;
          signal.addEventListener('abort', () => undefined);
        }));
        subtitleSearchServiceMock.search.mockResolvedValueOnce([]).mockResolvedValueOnce([result]);
        vod = vodRequest({ title: 'Alpha' });

        const automatic = run(null);
        await vi.waitFor(() => expect(suggestSearchTitle).toHaveBeenCalled());
        const signal = suggestSearchTitle.mock.calls[0][2] as AbortSignal;
        await run('Bravo');
        expect(signal.aborted).toBe(true);
        answer({ title: 'Charlie', year: 0, season: 0, episode: 0, originalTitle: '' });
        await automatic;

        expect(subtitleSearchServiceMock.search).toHaveBeenCalledTimes(2);
        expect(host.querySelector<HTMLInputElement>('input')?.value).toBe('Bravo');
        expect(host.textContent).toContain('Track 1');

        // Closing the overlay while the AI works keeps it closed.
        subtitleSearchServiceMock.search.mockResolvedValueOnce([]);
        suggestSearchTitle.mockClear();
        const again = run(null);
        await vi.waitFor(() => expect(suggestSearchTitle).toHaveBeenCalled());
        tracks.closeSubtitleSearch();
        answer({ title: 'Charlie', year: 0, season: 0, episode: 0, originalTitle: '' });
        await again;
        expect((trackInternals(tracks).subsOverlay as { visible: boolean }).visible).toBe(false);
      });

      it.each(['stop', 'switch to live', 'reload'])('handles a queued locked episode AI lookup on %s', async transition => {
        vi.mocked(LlmService.isReady).mockReturnValue(true);
        const protects = vi.spyOn(ParentalControlService, 'protects').mockReturnValue(true);
        subtitleSearchServiceMock.search.mockResolvedValueOnce([]);
        let dispatch!: () => void;
        const queued = new Promise<void>(resolve => { dispatch = resolve; });
        const sent: string[] = [];
        suggestSearchTitle.mockImplementation(async (title: string, _type: string, signal: AbortSignal) => {
          await queued;
          if (!signal.aborted) sent.push(title);
          return null;
        });
        vod = vodRequest({ kind: 'episode', title: 'Alpha' });
        tracks.attachVod(vod);
        const search = run(null);
        await vi.waitFor(() => expect(suggestSearchTitle).toHaveBeenCalled());
        if (transition !== 'reload') vod = null;
        if (transition === 'stop') tracks.stop();
        else tracks.resetForLoad(transition === 'reload');
        if (vod) tracks.attachVod(vod);
        dispatch();
        await search;
        protects.mockRestore();

        expect(sent).toEqual(transition === 'reload' ? ['Alpha'] : []);
        expect(tracks.isSubtitleSearchOpen()).toBe(transition === 'reload');
      });

      it('skips an AI title that only repeats the title already searched', async () => {
        vi.mocked(LlmService.isReady).mockReturnValue(true);
        subtitleSearchServiceMock.search.mockResolvedValue([]);
        suggestSearchTitle.mockResolvedValue({ title: 'alpha', year: 0, season: 0, episode: 0, originalTitle: '' });
        vod = vodRequest({ title: '|EN| Alpha' });

        await run(null);

        expect(subtitleSearchServiceMock.search).toHaveBeenCalledTimes(1);
        expect(lines()).toMatch(/outcome=unchanged results=0/);
      });

      it.each(['suspend', 'stop', 'switch', 'new search', 'active'])(
        'shows a late download failure only for the current search: %s', async transition => {
          const protects = vi.spyOn(ParentalControlService, 'protects').mockReturnValue(true);
          subtitleSearchServiceMock.search.mockResolvedValue([result]);
          vod = vodRequest({ title: 'Alpha' });
          tracks.attachVod(vod);
          await tracks.openSubtitleSearch();
          let fail!: (error: Error) => void;
          subtitleSearchServiceMock.download.mockImplementationOnce(() => new Promise((_, reject) => {
            fail = reject;
          }));
          const download = (tracks as unknown as {
            applyOnlineSubtitle(pick: typeof result): Promise<void>;
          }).applyOnlineSubtitle(result);

          if (transition === 'suspend') tracks.suspend();
          if (transition === 'stop') tracks.stop();
          if (transition === 'switch') {
            vod = vodRequest({ title: 'Bravo', itemId: 'm2' });
            tracks.resetForLoad();
            tracks.attachVod(vod);
          }
          if (transition === 'new search') await run('Bravo');
          fail(new Error('offline'));
          await download;
          protects.mockRestore();

          expect(tracks.isSubtitleSearchOpen()).toBe(transition === 'active' || transition === 'new search');
          if (transition === 'active') expect(host.textContent).toContain('Download failed');
          if (transition === 'new search') expect(host.textContent).toContain('Track 1');
          tracks.closeSubtitleSearch();
        },
      );

      it('keeps the overlay closed after a download when a typed search answers later', async () => {
        let answer: (value: unknown) => void = () => {};
        subtitleSearchServiceMock.search
          .mockResolvedValueOnce([result])
          .mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
        vod = vodRequest({ title: 'Alpha' });
        video = { textTracks: [], addTextTrack: vi.fn(() => ({ mode: 'disabled', cues: [], addCue: vi.fn(), removeCue: vi.fn() })) } as unknown as HTMLVideoElement;
        await run(null);
        const typed = run('Bravo');

        await (tracks as unknown as { applyOnlineSubtitle(r: unknown): Promise<void> }).applyOnlineSubtitle(result);
        answer([result]);
        await typed;

        expect((trackInternals(tracks).subsOverlay as { visible: boolean }).visible).toBe(false);
      });

      it('says nothing was found when the AI model fails, and never asks for a typed query', async () => {
        vi.mocked(LlmService.isReady).mockReturnValue(true);
        subtitleSearchServiceMock.search.mockResolvedValue([]);
        suggestSearchTitle.mockRejectedValue(new LlmError('quota', 'HTTP 429', 429));
        vod = vodRequest({ title: 'Alpha' });

        await run(null);
        expect(host.textContent).toContain('No subtitles found');
        expect(lines()).toMatch(/event=subtitle\.search\.ai_title outcome=failed reason=quota results=0/);

        suggestSearchTitle.mockClear();
        await run('Bravo');
        expect(suggestSearchTitle).not.toHaveBeenCalled();
      });
    });

    it('applies an online SRT result as a shown text track', async () => {
      subtitleSearchServiceMock.setAvailable(true);
      vod = {
        accountId: 'a',
        kind: 'vod',
        itemId: 'm1',
        title: 'Video 1',
        url: 'http://host/m',
        poster: '',
        resumeSecs: 0,
        onBack: vi.fn(),
        searchMeta: {},
        subtitles: [],
      };
      const textTracks: unknown[] = [];
      video = { textTracks } as unknown as HTMLVideoElement;
      const vodSubs = {
        addOnline: vi.fn(() => 0),
        show: vi.fn(),
        hide: vi.fn(),
        setOffset: vi.fn(),
        owns: vi.fn(() => false),
        sourceOf: vi.fn(() => -1),
        activeIndex: 0,
      };
      trackInternals(tracks).vodSubs = vodSubs;
      // What a menu redrawn by onChanged reads: the new track, already active.
      const seen: Array<{ label: string; active: boolean }[]> = [];
      const onChanged = vi.fn(() => {
        seen.push(tracks.getSubtitleTracks().map(({ label, active }) => ({ label, active })));
      });
      (trackInternals(tracks).options as { onChanged?: () => void }).onChanged = onChanged;

      await (
        tracks as unknown as {
          applyOnlineSubtitle(result: unknown): Promise<void>;
        }
      ).applyOnlineSubtitle({
        providerId: 'subdl',
        id: '1',
        language: 'l1',
        releaseName: 'Track 1',
        fileName: 'a.srt',
        format: 'srt',
        hearingImpaired: false,
        downloads: 0,
      });
      expect(tracks.getSubtitleTracks().some((item) => item.active)).toBe(true);
      // The full happy path ran (not the catch): the pick was persisted.
      expect(StorageService.setPickedOnlineSub).toHaveBeenCalled();
      // A menu opened while it downloaded lists the new track.
      expect(seen[seen.length - 1]).toContainEqual({ label: 'Track 1', active: true });
    });

    it('does not apply or persist an online result when the VOD changed mid-download', async () => {
      subtitleSearchServiceMock.setAvailable(true);
      const firstVod = vodRequest({
        accountId: 'a',
        kind: 'vod',
        itemId: 'm1',
        title: 'Video 1',
        url: 'http://host/m1',
      });
      vod = firstVod;
      video = { textTracks: [] } as unknown as HTMLVideoElement;
      const addOnline = vi.fn();
      trackInternals(tracks).vodSubs = {
        addOnline,
        show: vi.fn(),
        hide: vi.fn(),
        setOffset: vi.fn(),
        owns: vi.fn(() => false),
        activeIndex: -1,
      };
      let resolveDownload: (value: { text: string; format: 'srt' }) => void =
        () => {};
      subtitleSearchServiceMock.download.mockImplementationOnce(() =>
        new Promise((resolve) => {
          resolveDownload = resolve as typeof resolveDownload;
        }));
      const done = (
        tracks as unknown as {
          applyOnlineSubtitle(result: unknown): Promise<void>;
        }
      ).applyOnlineSubtitle({
        providerId: 'subdl',
        id: '1',
        language: 'l1',
        releaseName: 'Track 1',
        fileName: 'a.srt',
        format: 'srt',
        hearingImpaired: false,
        downloads: 0,
      });
      vod = { ...firstVod, itemId: 'm2', title: 'Video 2' };
      // user switched items before the download resolved
      resolveDownload({ text: 'WEBVTT\n\nx', format: 'srt' });
      await done;
      expect(addOnline).not.toHaveBeenCalled();
      expect(StorageService.setPickedOnlineSub).not.toHaveBeenCalled();
    });

    it('restores a remembered online subtitle from the idb cache without downloading', async () => {
      const activeVod = vodRequest({
        title: 'Video 1',
        url: 'http://host/vod.mp4',
      });
      vod = activeVod;
      video = { textTracks: [] } as unknown as HTMLVideoElement;
      const addOnline = vi.fn(() => 0);
      const vodSubs = {
        addOnline,
        show: vi.fn((index: number) => { vodSubs.activeIndex = index; }),
        hide: vi.fn(),
        setOffset: vi.fn(),
        owns: vi.fn(() => false),
        sourceOf: vi.fn(() => -1),
        activeIndex: -1,
      };
      trackInternals(tracks).vodSubs = vodSubs;
      // The pick was shown when it was saved, so it comes back shown.
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 1', lang: 'l1' });
      // Seed the pick + cache-hit for exactly this restore; `Once` + reset
      // keeps these mocks from leaking into later VOD tests. Clear `download`'s
      // history because a prior test in this file exercised it.
      subtitleSearchServiceMock.download.mockClear();
      vi.mocked(StorageService.getPickedOnlineSub).mockReturnValueOnce({
        providerId: 'subdl',
        id: '9',
        name: 'Track 1',
        lang: 'l1',
        format: 'srt',
      });
      vi.mocked(getCachedSubtitle).mockResolvedValueOnce(
        'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nhi\n',
      );
      const seen: Array<{ label: string; active: boolean }[]> = [];
      const onChanged = vi.fn(() => {
        seen.push(tracks.getSubtitleTracks().map(({ label, active }) => ({ label, active })));
      });
      (trackInternals(tracks).options as { onChanged?: () => void }).onChanged = onChanged;

      await (
        tracks as unknown as {
          restoreOnlineSubtitle(active: VodPlayback): Promise<void>;
        }
      ).restoreOnlineSubtitle(activeVod);
      expect(getCachedSubtitle).toHaveBeenCalledWith('subdl:9');
      expect(subtitleSearchServiceMock.download).not.toHaveBeenCalled();
      expect(addOnline).toHaveBeenCalled();
      expect(seen[seen.length - 1]).toContainEqual({ label: 'Track 1', active: true });
    });
  });

  describe('VOD attachment lifecycle', () => {
    it('attaches the sidecar subtitle tracks', () => {
      const vodSubs = { attach: vi.fn() };
      trackInternals(tracks).vodSubs = vodSubs;
      const subtitles = [{
        id: '1',
        name: 'Track 1',
        lang: 'l1',
        url: 'http://host/a.srt',
      }];
      const request = vodRequest({ subtitles });
      vod = request;

      tracks.attachVod(request);

      expect(vodSubs.attach).toHaveBeenCalledWith(video, subtitles);
    });

    it('splits sidecars: SRT/WebVTT to vodSubs, ASS to assSubs', () => {
      const vodSubs = { attach: vi.fn() };
      const assSubs = { attach: vi.fn() };
      const internals = trackInternals(tracks);
      internals.vodSubs = vodSubs;
      internals.assSubs = assSubs;
      const srt = {
        id: '1',
        name: 'Track 1',
        lang: 'l1',
        url: 'http://host/a.srt',
      };
      const ass = {
        id: '2',
        name: 'Track 2',
        lang: 'l2',
        url: 'http://host/b.ass',
      };
      const request = vodRequest({ subtitles: [srt, ass] });
      vod = request;

      tracks.attachVod(request);

      expect(vodSubs.attach).toHaveBeenCalledWith(video, [srt]);
      expect(assSubs.attach).toHaveBeenCalledWith(
        video,
        expect.anything(),
        [ass],
      );
    });

    it('tears down the ASS overlay on stop', () => {
      const assSubs = { destroy: vi.fn() };
      trackInternals(tracks).assSubs = assSubs;

      tracks.stop();

      expect(assSubs.destroy).toHaveBeenCalled();
    });
  });

  describe('subtitles muxed into a video file', () => {
    function embeddedTrack(number: number, name: string, language: string, forced = false) {
      return {
        track: { number, name, language, isDefault: true, isForced: forced },
        loaded: [] as Array<{ start: number; end: number; text: string }>,
        done: new Promise(() => {}),
        subscribe: vi.fn(() => () => {}),
        focus: vi.fn<(time: number) => void>(),
        advance: vi.fn<(time: number) => void>(),
        loadAll: vi.fn<() => void>(),
        pause: vi.fn<() => void>(),
        stop: vi.fn<() => void>(),
      };
    }

    function mkvVideo(native: Array<ReturnType<typeof textTrack>> = []): void {
      video = {
        audioTracks: undefined,
        textTracks: native as unknown as TextTrackList,
        currentTime: 0,
        addTextTrack: vi.fn(() => ({ kind: 'subtitles', mode: 'disabled', cues: [], addCue: vi.fn(), removeCue: vi.fn() })),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as HTMLVideoElement;
    }

    it('uses observed tracks without an index and respects saved choices and manual Off', () => {
      mkvVideo();
      const request = vodRequest({ url: 'http://host/movie/1.mkv' });
      vod = request;
      channel = null;
      probeMkvSubtitles.mockClear();
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 2', lang: 'l2' });
      const snapshot = { tracks: [
        embeddedTrack(2, 'Track 1', 'l1', true).track, embeddedTrack(3, 'Track 2', 'l2').track,
      ] };
      tracks.attachVod(request, 'proxy');
      tracks.inspectVod(snapshot);
      expect(tracks.getSubtitleTracks().map(item => item.active)).toEqual([false, true]);
      tracks.selectSubtitleTrack(-1);
      tracks.inspectVod(snapshot);
      expect(tracks.getSubtitleTracks().map(item => item.active)).toEqual([false, false]);
      tracks.resetForLoad(true);
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue(null);
      tracks.attachVod(request, 'proxy');
      tracks.inspectVod(snapshot);
      expect(tracks.getSubtitleTracks().map(item => item.active)).toEqual([true, false]);
      expect(probeMkvSubtitles).not.toHaveBeenCalled();
    });

    it('lists the embedded tracks', async () => {
      mkvVideo();
      const request = vodRequest({ url: 'http://host/movie/1.mkv' });
      vod = request;
      channel = null;
      probeMkvSubtitles.mockResolvedValueOnce({ outcome: 'found', audioTracks: [], tracks: [
        embeddedTrack(2, 'Track 1', 'l1'),
        embeddedTrack(3, '', 'l2'),
      ] });

      tracks.attachVod(request);
      await vi.waitFor(() => expect(tracks.getSubtitleTracks()).toHaveLength(2));

      expect(probeMkvSubtitles).toHaveBeenCalledWith('http://host/movie/1.mkv', expect.anything(), {
        cacheKey: 'x1:vod:10', store: expect.objectContaining({ label: 'session=1 load=7' }),
      });
      expect(tracks.getSubtitleTracks().map(item => item.label)).toEqual(['Track 1', 'l2']);
    });

    it('keeps native tracks and adds missing MKV tracks without duplicating a match', async () => {
      mkvVideo([textTrack('disabled', 'Track 1', 'l1'), textTrack('disabled', 'Native 2', 'l2')]);
      const request = vodRequest({ url: 'http://host/movie/1.mkv' });
      vod = request;
      channel = null;
      probeMkvSubtitles.mockResolvedValueOnce({ outcome: 'found', audioTracks: [], tracks: [
        embeddedTrack(2, 'Track 1', 'l1'), embeddedTrack(3, 'Track 1', 'l1', true),
        embeddedTrack(4, 'Track 3', 'l1'),
      ] });

      tracks.attachVod(request);
      await vi.waitFor(() => expect(tracks.getSubtitleTracks().map(item => item.label))
        .toEqual(['Track 1', 'Native 2', 'Track 1 (Forced)', 'Track 3']));
      tracks.selectSubtitleTrack(0);
      expect(video.textTracks[0].mode).toBe('showing');
      tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE + 2);
      expect(video.textTracks[0].mode).toBe('disabled');
    });

    it('shows the saved pick once the tracks are found', async () => {
      mkvVideo();
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 2', lang: 'l2' });
      const request = vodRequest({ url: 'http://host/movie/1.mkv' });
      vod = request;
      channel = null;
      const second = embeddedTrack(3, 'Track 2', 'l2');
      probeMkvSubtitles.mockResolvedValueOnce({ outcome: 'found', audioTracks: [], tracks: [embeddedTrack(2, 'Track 1', 'l1'), second] });

      tracks.attachVod(request);

      await vi.waitFor(() => expect(second.focus).toHaveBeenCalledWith(0));
      expect(tracks.getSubtitleTracks().map(item => item.active)).toEqual([false, true]);
    });

    it('refreshes the menu once the tracks are found', async () => {
      mkvVideo();
      const onChanged = vi.fn();
      const request = vodRequest({ url: 'http://host/movie/1.mkv' });
      vod = request;
      const withMenu = new PlayerTracks(pipeline(), {
        getVideoElement: () => video,
        getChannel: () => null,
        getVod: () => vod,
        playbackLabel: () => 'session=1 load=7',
        onChanged,
      });
      probeMkvSubtitles.mockResolvedValueOnce({ outcome: 'found', audioTracks: [], tracks: [embeddedTrack(2, 'Track 1', 'l1')] });

      withMenu.attachVod(request);

      await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
      expect(withMenu.getSubtitleTracks().map(item => item.label)).toEqual(['Track 1']);
    });

    it('reuses the tracks and their cues when the same file reloads', async () => {
      mkvVideo();
      const request = vodRequest({ url: 'http://host/movie/1.mkv' });
      vod = request;
      const found = embeddedTrack(2, 'Track 1', 'l1');
      probeMkvSubtitles.mockResolvedValueOnce({ outcome: 'found', audioTracks: [], tracks: [found] });
      tracks.attachVod(request);
      await vi.waitFor(() => expect(tracks.getSubtitleTracks()).toHaveLength(1));

      tracks.resetForLoad();
      tracks.attachVod(request);
      await vi.waitFor(() => expect(tracks.getSubtitleTracks().map(item => item.label)).toEqual(['Track 1']));

      expect(probeMkvSubtitles).toHaveBeenCalledTimes(1);
      expect(found.stop).not.toHaveBeenCalled();
    });

    it('stops the tracks when another file plays or playback stops', async () => {
      mkvVideo();
      const first = embeddedTrack(2, 'Track 1', 'l1');
      const second = embeddedTrack(2, 'Track 1', 'l1');
      probeMkvSubtitles
        .mockResolvedValueOnce({ outcome: 'found', audioTracks: [], tracks: [first] })
        .mockResolvedValueOnce({ outcome: 'found', audioTracks: [], tracks: [second] });
      const one = vodRequest({ url: 'http://host/movie/1.mkv' });
      vod = one;
      tracks.attachVod(one);
      await vi.waitFor(() => expect(tracks.getSubtitleTracks()).toHaveLength(1));

      const two = vodRequest({ url: 'http://host/movie/2.mkv', itemId: '11' });
      vod = two;
      tracks.resetForLoad();
      tracks.attachVod(two);
      expect(first.stop).toHaveBeenCalled();
      await vi.waitFor(() => expect(tracks.getSubtitleTracks()).toHaveLength(1));

      tracks.stop();
      expect(second.stop).toHaveBeenCalled();
    });

    it.each([
      { name: 'Track 9', forced: false },
      { name: 'Track 2', forced: true },
    ])('restores a better MKV match after a sidecar named $name starts', async ({ name, forced }) => {
      vi.stubGlobal('VTTCue', class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      mkvVideo();
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 2', lang: 'l2', forced });
      const request = vodRequest({
        url: 'http://host/movie/1.mkv',
        subtitles: [{ id: 's1', name, lang: 'l2', url: '', text: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n' }],
      });
      vod = request;
      channel = null;
      const named = embeddedTrack(3, 'Track 2', 'l2', forced);
      let answer: (value: { outcome: string; tracks: unknown[]; audioTracks: [] }) => void = () => {};
      probeMkvSubtitles.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));

      tracks.attachVod(request);
      tracks.applyNativeSubtitleSelection();
      expect(tracks.getSubtitleTracks().find(item => item.active)?.label).toBe(name);

      answer({ outcome: 'found', audioTracks: [], tracks: [named] });
      await vi.waitFor(() => expect(named.focus).toHaveBeenCalled());
      expect(tracks.getSubtitleTracks().find(item => item.active)?.label).toBe(forced ? 'Track 2 (Forced)' : 'Track 2');
    });

    describe('forced tracks', () => {
      function nativeAudio(enabled: number) {
        return [0, 1].map(i => ({ label: '', language: '', enabled: i === enabled }));
      }

      async function play(
        found: Array<ReturnType<typeof embeddedTrack>>,
        audioLanguages: string[],
        { defaultAudio = 0 } = {},
      ): Promise<void> {
        const request = vodRequest({ url: 'http://host/movie/1.mkv' });
        vod = request;
        channel = null;
        probeMkvSubtitles.mockResolvedValueOnce({ outcome: 'found', tracks: found,
          audioTracks: audioLanguages.map((language, i) => ({ language, isDefault: i === defaultAudio })) });
        tracks.attachVod(request);
        await vi.waitFor(() => expect(trackInternals(tracks).embeddedSubtitles).toBe(true));
      }

      function shown(): string | undefined {
        return tracks.getSubtitleTracks().find(item => item.active)?.label;
      }

      it('normalizes equivalent forc language codes but keeps region and script differences', () => {
        mkvVideo();
        const term = Object.keys(iso6392TTo1)[0];
        const two = iso6392TTo1[term];
        const b = Object.keys(iso6392BTo1).find(code => iso6392BTo1[code] === two)!;
        vod = vodRequest({ url: 'http://host/a.mp4' });
        tracks.attachVod(vod, 'proxy');
        tracks.inspectVod({ tracks: [
          { ...embeddedTrack(3, 'Track 1', term).track, forcedBy: [two] },
          { ...embeddedTrack(4, 'Track 2', b).track, forcedBy: [term] },
          { ...embeddedTrack(5, 'Track 3', `${two}-AA`).track, forcedBy: [`${term}-BB`] },
          { ...embeddedTrack(6, 'Track 4', `${two}-Abcd`).track, forcedBy: [`${term}-Efgh`] },
        ] });
        expect(tracks.getSubtitleTracks().map(track => track.label)).toEqual([
          'Track 1 (Forced)', 'Track 2 (Forced)', 'Track 3', 'Track 4',
        ]);
      });

      it.each(['probe', 'proxy'] as const)('falls back to enabled audio when the playing track has no language (%s)', async mode => {
        mkvVideo();
        Object.defineProperty(video, 'audioTracks', { value: nativeAudio(1) });
        const audioTracks = [{ language: 'qaa', isDefault: true }, { language: '', isDefault: false }];
        const forced = [embeddedTrack(3, 'Track 1', 'qab', true).track, embeddedTrack(4, 'Track 2', 'qaa', true).track];
        tracks = new PlayerTracks(pipeline(), {
          getVideoElement: () => video, getChannel: () => null, getVod: () => vod, playbackLabel: () => 'session=1 load=7',
          getMediaProbe: async () => ({
            videoCodec: 'avc1', audioCodec: 'mp4a', width: 640, height: 360, hdr: '', fps: 24, audioTracks,
            mp4Tracks: forced.map(description => ({ description: { ...description, mp4Codec: 'tx3g' },
              samples: [{ start: 600, end: 601, offset: 100, size: 4 }] })),
          }),
        });
        vod = vodRequest({ url: 'http://host/a.mp4' });
        tracks.attachVod(vod, mode);
        if (mode === 'proxy') tracks.inspectVod({ audioTracks, tracks: forced });
        await vi.waitFor(() => expect(tracks.getSubtitleTracks()).toHaveLength(2));
        expect(shown()).toBe('Track 2 (Forced)');
        tracks.selectSubtitleTrack(-1);
        tracks.refreshAutoSubtitle();
        expect(shown()).toBeUndefined();
        tracks.stop();
      });

      it.each(['probe', 'proxy'] as const)('keeps a manual pick between identically named audio tracks when %s metadata arrives', async mode => {
        mkvVideo();
        const list = nativeAudio(0).map(item => ({ ...item, label: 'Track' }));
        Object.defineProperty(video, 'audioTracks', { value: list });
        const audioTracks = [{ language: 'qaa', isDefault: true }, { language: 'qab', isDefault: false }];
        const description = embeddedTrack(7, 'Track 7', 'qab', true).track;
        const info = {
          videoCodec: 'avc1', audioCodec: 'mp4a', width: 640, height: 360, hdr: '', fps: 24, audioTracks,
          mp4Tracks: [{ description: { ...description, mp4Codec: 'tx3g' as const },
            samples: [{ start: 600, end: 601, offset: 100, size: 4 }] }],
        };
        tracks = new PlayerTracks(pipeline(), {
          getVideoElement: () => video, getChannel: () => null, getVod: () => vod,
          getMediaProbe: () => Promise.resolve(info), playbackLabel: () => 'session=1 load=7',
        });
        vod = vodRequest({ url: 'http://host/a.mp4' });
        tracks.attachVod(vod, mode);
        tracks.selectAudioTrack(1);
        vi.mocked(StorageService.getAudioPref).mockReturnValue({ name: 'Track', lang: '' });
        if (mode === 'proxy') tracks.inspectVod({ tracks: [description], audioTracks });
        await vi.waitFor(() => expect(tracks.getSubtitleTracks()).toHaveLength(1));
        expect(list.map(track => track.enabled)).toEqual([false, true]);
        expect(shown()).toBe('Track 7 (Forced)');
        tracks.stop();
      });

      it('uses MP4 audio languages to restore the audio pick and follow it with forced subtitles', () => {
        mkvVideo();
        const list = nativeAudio(0);
        Object.defineProperty(video, 'audioTracks', { value: list });
        vi.mocked(StorageService.getAudioPref).mockReturnValue({ name: '', lang: 'qab' });
        vod = vodRequest({ url: 'http://host/a.m4v' });
        tracks.attachVod(vod, 'proxy');
        tracks.inspectVod({
          audioTracks: [{ language: 'qaa', isDefault: true }, { language: 'qab', isDefault: false }],
          tracks: [embeddedTrack(3, 'Track 1', 'qaa', true).track, embeddedTrack(4, 'Track 2', 'qab', true).track],
        });
        expect(list.map(track => track.enabled)).toEqual([false, true]);
        expect(shown()).toBe('Track 2 (Forced)');
        tracks.selectAudioTrack(0);
        expect(shown()).toBe('Track 1 (Forced)');
        tracks.selectSubtitleTrack(-1);
        tracks.selectAudioTrack(1);
        expect(shown()).toBeUndefined();
      });

      it('does not assign MP4 labels by position when native languages disagree', () => {
        mkvVideo();
        const list = nativeAudio(0);
        list[0].language = 'qab';
        Object.defineProperty(video, 'audioTracks', { value: list });
        vod = vodRequest({ url: 'http://host/a.mov' });
        tracks.attachVod(vod, 'proxy');
        const before = tracks.getAudioTracks();
        tracks.inspectVod({ tracks: [], audioTracks: [
          { language: 'qaa', isDefault: true }, { language: 'qab', isDefault: false },
        ] });
        expect(tracks.getAudioTracks()).toEqual(before);
      });

      it('uses the enabled file audio as a fallback when no native audio list is available', () => {
        mkvVideo();
        vod = vodRequest({ url: 'http://host/a.mp4' });
        tracks.attachVod(vod, 'proxy');
        tracks.inspectVod({
          audioTracks: [{ language: 'qaa', isDefault: false }, { language: 'qab', isDefault: true }],
          tracks: [embeddedTrack(3, 'Track 1', 'qaa', true).track, embeddedTrack(4, 'Track 2', 'qab', true).track],
        });
        expect(shown()).toBe('Track 2 (Forced)');
      });

      beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
      });

      it('are listed and labeled, and with no pick saved the audio language\'s one shows', async () => {
        mkvVideo();
        const full = embeddedTrack(2, 'Track 1', 'l1');
        const forcedL2 = embeddedTrack(3, 'Track 2', 'l2', true);

        await play([full, forcedL2], ['l2']);

        expect(tracks.getSubtitleTracks().map(item => item.label)).toEqual(['Track 1', 'Track 2 (Forced)']);
        expect(shown()).toBe('Track 2 (Forced)');
        expect(forcedL2.focus).toHaveBeenCalledWith(0);
      });

      it('respect the flag of a file\'s only track', async () => {
        mkvVideo();
        const only = embeddedTrack(2, '', 'l2', true);

        await play([only], ['l2']);

        expect(only.focus).toHaveBeenCalled();
      });

      it('stay off when none is in the audio\'s language', async () => {
        mkvVideo();
        const forcedL2 = embeddedTrack(3, '', 'l2', true);

        await play([embeddedTrack(2, 'Track 1', 'l1'), forcedL2], ['l1']);

        expect(shown()).toBeUndefined();
        expect(forcedL2.focus).not.toHaveBeenCalled();
      });

      it('turn off with Off, and give way to a chosen subtitle', async () => {
        mkvVideo();
        const full = embeddedTrack(2, 'Track 1', 'l1');
        const forcedL2 = embeddedTrack(3, '', 'l2', true);
        await play([full, forcedL2], ['l2']);

        tracks.selectSubtitleTrack(-1);
        expect(forcedL2.pause).toHaveBeenCalled();
        expect(shown()).toBeUndefined();

        tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE);
        expect(shown()).toBe('Track 1');
      });

      it('follow the audio track the viewer picks', async () => {
        mkvVideo();
        (video as unknown as { audioTracks: unknown }).audioTracks = nativeAudio(0);
        const forcedL1 = embeddedTrack(3, '', 'l1', true);
        const forcedL2 = embeddedTrack(4, '', 'l2', true);
        await play([embeddedTrack(2, 'Track 1', 'l3'), forcedL1, forcedL2], ['l1', 'l2']);
        expect(forcedL1.focus).toHaveBeenCalled();
        expect(forcedL2.focus).not.toHaveBeenCalled();

        tracks.selectAudioTrack(1);

        expect(forcedL1.pause).toHaveBeenCalled();
        expect(forcedL2.focus).toHaveBeenCalled();
      });

      it('leave a saved pick alone when the audio changes', async () => {
        mkvVideo();
        vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 1', lang: 'l3' });
        (video as unknown as { audioTracks: unknown }).audioTracks = nativeAudio(0);
        const forcedL2 = embeddedTrack(4, '', 'l2', true);
        await play([embeddedTrack(2, 'Track 1', 'l3'), forcedL2], ['l1', 'l2']);
        expect(shown()).toBe('Track 1');

        tracks.selectAudioTrack(1);

        expect(forcedL2.focus).not.toHaveBeenCalled();
        expect(shown()).toBe('Track 1');
      });

      it.each([false, true])('restores an unnamed pick after native deduplication (forced=%s)', async forced => {
        mkvVideo([textTrack('disabled', '', 'l1')]);
        vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'l1', lang: 'l1', forced });
        await play([embeddedTrack(2, '', 'l1'), embeddedTrack(3, '', 'l1', true)], ['l1']);
        expect(tracks.getSubtitleTracks().find(item => item.active)?.index).toBe(forced ? VOD_SUBTITLE_BASE + 1 : 0);
      });

      it('keeps Off through late arrivals but starts a new item in automatic mode', async () => {
        mkvVideo();
        const pending = play([embeddedTrack(2, 'Track 1', 'l1', true)], ['l1']);
        tracks.selectSubtitleTrack(-1);
        await pending;
        tracks.refreshAutoSubtitle();
        expect(shown()).toBeUndefined();
        tracks.resetForLoad();
        mkvVideo();
        vod = vodRequest({ url: 'http://host/movie/2.mkv', itemId: '11' });
        probeMkvSubtitles.mockResolvedValueOnce({ outcome: 'found', tracks: [embeddedTrack(2, 'Track 2', 'l1', true)],
          audioTracks: [{ language: 'l1', isDefault: true }] });
        tracks.attachVod(vod);
        await vi.waitFor(() => expect(shown()).toBe('Track 2 (Forced)'));
      });

      it('keeps an unnamed manual native pick when a forced track arrives', async () => {
        const native = textTrack('disabled', '', 'und');
        mkvVideo([native]);
        const pending = play([embeddedTrack(2, 'Track 1', 'l1', true)], ['l1']);
        tracks.selectSubtitleTrack(0);
        vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: '', lang: '' });
        await pending;
        expect(native.mode).toBe('showing');
        expect(tracks.getSubtitleTracks().filter(t => t.active).map(t => t.index)).toEqual([0]);
      });

      it('pairs unnamed native and MKV tracks without hiding another edition', async () => {
        mkvVideo([textTrack('disabled', '', 'l1')]);
        await play([embeddedTrack(2, '', 'l1'), embeddedTrack(3, '', 'l1')], ['l1']);
        expect(tracks.getSubtitleTracks().map(item => item.index)).toEqual([0, VOD_SUBTITLE_BASE + 1]);
      });

      it('upgrades a provisional forced match when the saved native track arrives', async () => {
        const native: ReturnType<typeof textTrack>[] = [];
        mkvVideo(native);
        vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ name: 'Track 2', lang: 'l1', off: false });
        const forced = embeddedTrack(2, 'Track 1', 'l1', true);
        await play([forced], ['l1']);
        expect(shown()).toBe('Track 1 (Forced)');
        native.push(textTrack('disabled', 'Track 2', 'l1'));
        tracks.applyNativeSubtitleSelection();
        expect(shown()).toBe('Track 2');
        expect(forced.pause).toHaveBeenCalled();
      });

      it('does not interrupt a language match for an equally good native match', async () => {
        const native: ReturnType<typeof textTrack>[] = [];
        mkvVideo(native);
        vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ name: 'Track 3', lang: 'l1', off: false });
        const full = embeddedTrack(2, 'Track 1', 'l1');
        await play([full], ['l1']);
        native.push(textTrack('showing', 'Track 2', 'l1'));
        tracks.applyNativeSubtitleSelection();
        expect(shown()).toBe('Track 1');
        expect(native[0].mode).toBe('disabled');
        expect(full.focus).toHaveBeenCalledTimes(1);
      });

      it.each(['native', 'embedded'])('restores the unnamed region when %s tracks arrive first', async first => {
        const label = vi.spyOn(subtitleTracks, 'subtitleLanguageName').mockReturnValue('Track 1');
        onTestFinished(() => { label.mockRestore(); });
        const native = textTrack('disabled', '', 'l1-AA');
        const list = first === 'native' ? [native] : [];
        mkvVideo(list);
        vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ name: 'Track 1', lang: 'l1-AA', off: false });
        const other = embeddedTrack(2, '', 'l1-BB');
        await play([other, embeddedTrack(3, '', 'l1-AA')], ['l1']);
        if (first === 'embedded') {
          list.push(native);
          tracks.applyNativeSubtitleSelection();
        }
        expect(tracks.getSubtitleTracks().filter(item => item.active).map(item => item.index))
          .toEqual([first === 'native' ? 0 : VOD_SUBTITLE_BASE + 1]);
        expect(other.focus).not.toHaveBeenCalled();
      });

      it('keeps regional editions distinct even when the language picker groups them', async () => {
        const group = vi.spyOn(subtitleTracks, 'subtitleTag').mockReturnValue('l1');
        onTestFinished(() => { group.mockRestore(); });
        mkvVideo([textTrack('disabled', 'Track 1', 'l1-BB')]);
        vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ name: 'Track 1', lang: 'l1-AA', off: false });
        const first = embeddedTrack(2, 'Track 1', 'l1-AA');
        await play([first, embeddedTrack(3, 'Track 1', 'l1-BB')], ['l1']);
        expect(tracks.getSubtitleTracks().map(item => item.index)).toEqual([0, VOD_SUBTITLE_BASE]);
        expect(first.focus).toHaveBeenCalled();
      });

      it('keeps a late native track selectable without drawing over the active subtitle', async () => {
        const native: Array<ReturnType<typeof textTrack>> = [];
        mkvVideo(native);
        await play([embeddedTrack(2, 'Track 1', 'l1', true)], ['l1']);
        native.push(textTrack('showing', 'Track 2', 'l2'));
        tracks.applyNativeSubtitleSelection();
        expect(native[0].mode).toBe('disabled');
        expect(shown()).toBe('Track 1 (Forced)');
        tracks.selectSubtitleTrack(0);
        expect(shown()).toBe('Track 2');
      });

      it('does not interrupt a playing MKV track when its native duplicate arrives', async () => {
        const native: Array<ReturnType<typeof textTrack>> = [];
        mkvVideo(native);
        const full = embeddedTrack(2, 'Track 1', 'l1');
        await play([full], ['l1']);
        tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE);
        native.push(textTrack('showing', 'Track 1', 'l1'));
        tracks.applyNativeSubtitleSelection();
        expect(tracks.getSubtitleTracks().map(item => [item.index, item.active])).toEqual([[VOD_SUBTITLE_BASE, true]]);
        expect(native[0].mode).toBe('disabled');
        expect(full.focus).toHaveBeenCalledTimes(1);
        tracks.selectSubtitleTrack(-1);
        expect(tracks.getSubtitleTracks().map(item => [item.index, item.active])).toEqual([[0, false]]);
      });

      it('follows late enabled audio without a separate change event', async () => {
        mkvVideo();
        await play([embeddedTrack(2, 'Track 1', 'l1', true), embeddedTrack(3, 'Track 2', 'l2', true)], ['l1', 'l2']);
        expect(shown()).toBe('Track 1 (Forced)');
        (video as unknown as { audioTracks: unknown }).audioTracks = [{ label: '', language: 'l2', enabled: true }];
        tracks.applyNativeAudioSelection();
        expect(shown()).toBe('Track 2 (Forced)');
      });

      it('follow an audio change the element reports', async () => {
        mkvVideo();
        const audio = nativeAudio(0);
        (video as unknown as { audioTracks: unknown }).audioTracks = audio;
        const forcedL2 = embeddedTrack(4, '', 'l2', true);
        await play([embeddedTrack(2, 'Track 1', 'l3'), forcedL2], ['l1', 'l2']);
        expect(forcedL2.focus).not.toHaveBeenCalled();

        audio[0].enabled = false;
        audio[1].enabled = true;
        tracks.refreshAutoSubtitle();

        expect(forcedL2.focus).toHaveBeenCalled();
      });

      it('take the file\'s default audio when the element lists fewer tracks than the file', async () => {
        mkvVideo();
        (video as unknown as { audioTracks: unknown }).audioTracks = [{ label: '', language: '', enabled: true }];
        const forcedL1 = embeddedTrack(3, '', 'l1', true);
        const forcedL2 = embeddedTrack(4, '', 'l2', true);

        await play([embeddedTrack(2, 'Track 1', 'l3'), forcedL1, forcedL2], ['l1', 'l2'], { defaultAudio: 1 });

        expect(forcedL2.focus).toHaveBeenCalled();
        expect(forcedL1.focus).not.toHaveBeenCalled();
      });

      it('come back as picked, not as the full track of the same name', async () => {
        mkvVideo();
        vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 1', lang: 'l1', forced: true });
        const full = embeddedTrack(2, 'Track 1', 'l1');
        const forced = embeddedTrack(3, 'Track 1', 'l1', true);

        await play([full, forced], ['l2']);

        expect(forced.focus).toHaveBeenCalled();
        expect(full.focus).not.toHaveBeenCalled();
      });

      it('are saved as forced when picked', async () => {
        mkvVideo();
        await play([embeddedTrack(2, 'Track 1', 'l1'), embeddedTrack(3, 'Track 1', 'l1', true)], ['l1']);

        tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE + 1);

        expect(StorageService.setSubtitlePref).toHaveBeenLastCalledWith(expect.any(String),
          expect.objectContaining({ name: 'Track 1', forced: true }));
      });

      it('tell the viewer when the track on screen stops loading, and keep quiet for one that is not', async () => {
        mkvVideo();
        const full = embeddedTrack(2, 'Track 1', 'l1') as ReturnType<typeof embeddedTrack> & { onPaused: (() => void) | null };
        const forcedL2 = embeddedTrack(3, '', 'l2', true) as ReturnType<typeof embeddedTrack> & { onPaused: (() => void) | null };
        await play([full, forcedL2], ['l2']);
        vi.mocked(showToast).mockClear();

        full.onPaused!();
        expect(showToast).not.toHaveBeenCalled();
        forcedL2.onPaused!();
        expect(showToast).toHaveBeenCalledWith('Subtitle loading failed');
      });
    });

    it('does not read a file that is not an MKV', () => {
      mkvVideo();
      const request = vodRequest({ url: 'http://host/movie/1.mp4' });
      vod = request;

      tracks.attachVod(request);

      expect(probeMkvSubtitles).not.toHaveBeenCalled();
    });

    it('drops tracks found after playback moved on', async () => {
      mkvVideo();
      const request = vodRequest({ url: 'http://host/movie/1.mkv' });
      vod = request;
      const found = embeddedTrack(2, 'Track 1', 'l1');
      let answer: (value: { outcome: string; tracks: unknown[]; audioTracks: [] }) => void = () => {};
      probeMkvSubtitles.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));

      tracks.attachVod(request);
      tracks.stop();
      answer({ outcome: 'found', audioTracks: [], tracks: [found] });

      await vi.waitFor(() => expect(found.stop).toHaveBeenCalled());
      expect(tracks.getSubtitleTracks()).toEqual([]);
    });
  });

  it('clears VOD subtitle state on a new load and stop', () => {
    const subs = { stop: vi.fn() };
    const vodSubs = { clear: vi.fn() };
    const assSubs = { destroy: vi.fn() };
    const internals = tracks as unknown as {
      subs: typeof subs;
      vodSubs: typeof vodSubs;
      assSubs: typeof assSubs;
      vodTextSidecars: unknown[];
      vodAssSidecars: unknown[];
      activeAssIndex: number;
    };
    internals.subs = subs;
    internals.vodSubs = vodSubs;
    internals.assSubs = assSubs;
    internals.vodTextSidecars = [{}];
    internals.vodAssSidecars = [{}];
    internals.activeAssIndex = 0;

    tracks.resetForLoad();
    tracks.suspend();
    tracks.stop();

    expect(subs.stop).toHaveBeenCalledTimes(3);
    expect(vodSubs.clear).toHaveBeenCalledTimes(2);
    expect(assSubs.destroy).toHaveBeenCalledTimes(2);
    expect(internals.vodTextSidecars).toEqual([]);
    expect(internals.vodAssSidecars).toEqual([]);
    expect(internals.activeAssIndex).toBe(-1);
  });
});

describe('PlayerTracks Luna audio', () => {
  let video: HTMLVideoElement;
  let luna: Array<{ index: number; language: string; selected: boolean }>;
  let selectLunaAudio: Mock<PlayerPipeline['selectLunaAudio']>;
  let tracks: PlayerTracks;
  let log: MockInstance<typeof console.log>;

  const manifest = (audio: Array<{ name: string; lang: string; atmos?: boolean }>) => ({
    audio: audio.map(item => ({ ...item, isDefault: false })),
    subtitles: [],
    closedCaptions: [],
    variants: [],
    qualityTiers: [],
    masterUrl: '',
  });
  const logged = (): string => log.mock.calls.map(args => args.join(' ')).join('\n');

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(StorageService.getAudioPref).mockReturnValue(null);
    luna = [
      { index: 0, language: 'l1', selected: true },
      { index: 1, language: 'l2', selected: false },
    ];
    selectLunaAudio = vi.fn(() => Promise.resolve(true));
    video = { audioTracks: undefined, textTracks: [] } as unknown as HTMLVideoElement;
    tracks = new PlayerTracks(pipeline({
      isLunaActive: () => true,
      lunaAudioTracks: () => luna,
      selectLunaAudio,
    }), {
      getVideoElement: () => video,
      getChannel: () => CHANNEL,
      getVod: () => null,
      playbackLabel: () => 'session=1 load=7',
    });
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    log.mockRestore();
  });

  it('withholds Atmos when equal track counts conceal a language mismatch', () => {
    luna[1].language = 'l1';
    tracks.applyManifest(manifest([
      { name: 'Track 1', lang: 'l1', atmos: true },
      { name: 'Track 2', lang: 'l2' },
    ]));
    expect(tracks.lunaAtmos()).toBe(false);
  });

  it('pairs regional names and Atmos together when UMS reverses the order', () => {
    luna[0].language = 'l1-B';
    luna[1].language = 'l1-A';
    tracks.applyManifest(manifest([
      { name: 'Track 1', lang: 'l1-A', atmos: true },
      { name: 'Track 2', lang: 'l1-B' },
    ]));
    expect(tracks.getAudioTracks().map(track => track.label)).toEqual(['Track 2', 'Track 1']);
    expect(tracks.lunaAtmos()).toBe(false);
    luna[0].selected = false;
    luna[1].selected = true;
    expect(tracks.lunaAtmos()).toBe(true);
  });

  it('names UMS audio from the manifest, pairing same-language renditions in order', () => {
    luna = [
      { index: 0, language: 'l1', selected: false },
      { index: 1, language: 'l2', selected: true },
      { index: 2, language: 'l1', selected: false },
    ];
    tracks.applyManifest(manifest([
      { name: 'Track 1', lang: 'l1' },
      { name: 'Track 2', lang: 'l1' },
      { name: 'Track 3', lang: 'l2' },
    ]));

    expect(tracks.getAudioTracks()).toEqual([
      { index: 0, label: 'Track 1', active: false, available: true },
      { index: 1, label: 'Track 3', active: true, available: true },
      { index: 2, label: 'Track 2', active: false, available: true },
    ]);
    expect(logged()).toContain(
      'event=audio.luna.tracks session=1 load=7 count=3 manifest=3 naming=manifest pick=none index=1');
  });

  it('names UMS audio by position when UMS lists no languages, but does not switch to a saved pick', () => {
    vi.mocked(StorageService.getAudioPref).mockReturnValue({ name: 'Track 2', lang: '' });
    luna = [
      { index: 0, language: '', selected: true },
      { index: 1, language: '', selected: false },
    ];
    tracks.applyManifest(manifest([{ name: 'Track 1', lang: 'l1' }, { name: 'Track 2', lang: 'l2' }]));

    expect(tracks.getAudioTracks().map(item => item.label)).toEqual(['Track 1', 'Track 2']);
    expect(selectLunaAudio).not.toHaveBeenCalled();
    expect(logged()).toContain(
      'event=audio.luna.tracks session=1 load=7 count=2 manifest=2 naming=order pick=unpaired index=0');
  });

  it('labels UMS audio by language or position when the manifest does not pair', () => {
    luna = [
      { index: 0, language: 'l1', selected: true },
      { index: 1, language: '', selected: false },
    ];
    tracks.applyManifest(manifest([{ name: 'Track 1', lang: 'l1' }]));

    expect(tracks.getAudioTracks().map(item => item.label)).toEqual(['l1', 'Audio 2']);
    expect(logged()).toContain('event=audio.luna.tracks session=1 load=7 count=2 manifest=1 naming=count_mismatch');
  });

  it('numbers unnamed UMS tracks that share a language instead of repeating it', () => {
    luna = [
      { index: 0, language: 'l1', selected: true },
      { index: 1, language: 'l1', selected: false },
      { index: 2, language: 'l2', selected: false },
    ];
    tracks.applyManifest(manifest([]));

    expect(tracks.getAudioTracks().map(item => item.label)).toEqual(['Audio 1', 'Audio 2', 'l2']);
  });

  it('shows no audio menu when UMS lists one track, whatever the manifest declares', () => {
    luna = [{ index: 0, language: 'l1', selected: true }];
    tracks.applyManifest(manifest([{ name: 'Track 1', lang: 'l1' }, { name: 'Track 2', lang: 'l2' }]));

    expect(tracks.getAudioTracks()).toHaveLength(1);
    expect(logged()).not.toContain('event=audio.luna.tracks');
  });

  it('reapplies the saved pick once UMS lists the audio and the manifest settles', () => {
    vi.mocked(StorageService.getAudioPref).mockReturnValue({ name: 'Track 2', lang: 'l2' });

    tracks.applyLunaAudioSelection();
    expect(selectLunaAudio).not.toHaveBeenCalled();
    tracks.applyManifest(manifest([{ name: 'Track 1', lang: 'l1' }, { name: 'Track 2', lang: 'l2' }]));
    tracks.applyLunaAudioSelection();

    expect(selectLunaAudio).toHaveBeenCalledExactlyOnceWith(1);
    expect(StorageService.getAudioPref).toHaveBeenCalledWith(channelKey(CHANNEL));
    expect(StorageService.setAudioPref).not.toHaveBeenCalled();
    expect(logged()).toContain('event=audio.luna.tracks session=1 load=7 count=2 manifest=2 naming=manifest pick=saved index=1');
  });

  it('matches a saved language when the manifest failed', () => {
    vi.mocked(StorageService.getAudioPref).mockReturnValue({ name: 'Track 2', lang: 'l2' });

    tracks.applyManifest(manifest([]));

    expect(selectLunaAudio).toHaveBeenCalledExactlyOnceWith(1);
    expect(logged()).toContain('naming=no_manifest pick=saved index=1');
  });

  it('keeps the stream default when the saved pick is not offered', () => {
    vi.mocked(StorageService.getAudioPref).mockReturnValue({ name: 'Track 9', lang: 'l9' });

    tracks.applyManifest(manifest([{ name: 'Track 1', lang: 'l1' }, { name: 'Track 2', lang: 'l2' }]));

    expect(selectLunaAudio).not.toHaveBeenCalled();
    expect(logged()).toContain('pick=missed index=0');
  });

  it('switches Luna audio and remembers it only once UMS confirms', async () => {
    tracks.applyManifest(manifest([{ name: 'Track 1', lang: 'l1' }, { name: 'Track 2', lang: 'l2' }]));
    selectLunaAudio.mockResolvedValueOnce(false);

    tracks.selectAudioTrack(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(StorageService.setAudioPref).not.toHaveBeenCalled();
    // The menu reads UMS's selection, which a refused switch left alone.
    expect(tracks.getAudioTracks().map(item => item.active)).toEqual([true, false]);

    tracks.selectAudioTrack(1);
    await vi.waitFor(() => expect(StorageService.setAudioPref).toHaveBeenCalledWith(
      channelKey(CHANNEL), { name: 'Track 2', lang: 'l2' }));
    expect(selectLunaAudio).toHaveBeenCalledTimes(2);
  });

  it("leaves the placeholder's own audio tracks alone", () => {
    const audio = [audioTrack(true, '', ''), audioTrack(false, '', '')];
    video = { audioTracks: audio, textTracks: [] } as unknown as HTMLVideoElement;
    vi.mocked(StorageService.getAudioPref).mockReturnValue({ name: '', lang: 'l2' });

    tracks.applyNativeAudioSelection();

    expect(audio.map(item => item.enabled)).toEqual([true, false]);
  });
});

describe('PlayerTracks subtitle translation', () => {
  const SRT = '1\n00:00:01,000 --> 00:00:02,000\nAlpha\n\n2\n00:00:03,000 --> 00:00:04,000\nBravo\n';
  let cueList: Array<{ startTime: number; endTime: number; text: string }>;
  let vod: VodPlayback;
  let tracks: PlayerTracks;
  let hidden: boolean;
  const onChanged = vi.fn();

  function config(preferredLanguage: string): ReturnType<typeof StorageService.getOnlineSubtitleConfig> {
    return { ...StorageService.getOnlineSubtitleConfig(), preferredLanguage };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('VTTCue', class {
      constructor(public startTime: number, public endTime: number, public text: string) {}
    });
    cueList = [];
    const renderer = {
      kind: 'subtitles',
      mode: 'disabled',
      // Like a browser, a disabled track lists no cues.
      get cues() { return this.mode === 'disabled' ? null : cueList; },
      addCue: (cue: (typeof cueList)[number]) => cueList.push(cue),
      removeCue: (cue: (typeof cueList)[number]) => cueList.splice(cueList.indexOf(cue), 1),
    };
    const video = {
      textTracks: [renderer] as unknown as TextTrackList,
      currentTime: 0,
      addTextTrack: vi.fn(() => renderer),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLVideoElement;
    vi.mocked(StorageService.getSubtitlePref).mockReturnValue(null);
    vi.mocked(StorageService.getSubtitleOffset).mockReturnValue(0);
    vi.mocked(StorageService.getPickedOnlineSub).mockReturnValue(null);
    vi.mocked(StorageService.getOnlineSubtitleConfig).mockReturnValue(config('de'));
    vi.mocked(LlmService.isReady).mockReturnValue(true);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(LlmService.runText).mockImplementation(async (task: LlmTextTask) => ({
      text: task.user.split('\n').map(line => `${line} (de)`).join('\n'),
      cached: false,
    }));
    vod = vodRequest({ subtitles: [{ id: '1', name: 'Track 1', lang: 'l1', url: '', text: SRT }] });
    hidden = false;
    tracks = new PlayerTracks(pipeline(), {
      getVideoElement: () => video,
      getChannel: () => null,
      getVod: () => vod,
      isHidden: () => hidden,
      playbackLabel: () => 'session=1 load=7',
      onChanged,
    });
    tracks.attachVod(vod);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function showSource(): Promise<void> {
    tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE);
    await vi.waitFor(() => expect(cueList).toHaveLength(2));
  }

  describe('of a track embedded in an MKV', () => {
    const embedded = () => ({
      track: { number: 2, name: 'Track 1', language: 'l1', isDefault: true, isForced: false },
      loaded: [{ start: 1, end: 2, text: 'Alpha' }],
      done: new Promise(() => {}),
      subscribe: vi.fn(() => () => {}),
      focus: vi.fn<(time: number) => void>(),
      advance: vi.fn<(time: number) => void>(),
      pause: vi.fn<() => void>(),
      stop: vi.fn<() => void>(),
    });

    async function playEmbedded(native = false, proxy = false): Promise<ReturnType<typeof embedded>> {
      // The test video lists its renderer up front, as if the TV listed a subtitle.
      const listed = (tracks as unknown as { options: { getVideoElement: () => HTMLVideoElement } })
        .options.getVideoElement().textTracks as unknown as unknown[];
      listed.length = 0;
      if (native) listed.push(textTrack('disabled', 'Track 1', 'l1'));
      const found = embedded();
      if (!proxy) probeMkvSubtitles.mockResolvedValueOnce({ outcome: 'found', audioTracks: [], tracks: [found] });
      vod = vodRequest({ url: 'http://host/movie/1.mkv' });
      tracks.resetForLoad();
      tracks.attachVod(vod, proxy ? 'proxy' : 'probe');
      if (proxy) {
        tracks.inspectVod({ tracks: [found.track] });
        tracks.inspectVod({ cues: [{ ...found.loaded[0], track: 2, offset: 1 }] });
      }
      await vi.waitFor(() => expect(tracks.getSubtitleTracks()[0]?.label).toBe('Track 1'));
      return found;
    }

    it.each([false, true])('translates through a native duplicate and restores it (proxy=%s)', async proxy => {
      await playEmbedded(true, proxy);
      tracks.selectSubtitleTrack(0);
      await vi.waitFor(() => expect(tracks.subtitleTranslationLabel()).toBe('Translate to Deutsch'));
      tracks.translateSubtitles();
      await vi.waitFor(() => expect(cueList[0]?.text).toBe('Alpha (de)'));
      expect(tracks.getSubtitleTracks()).toHaveLength(2);
      tracks.stop();
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 1', lang: 'l1', translateTo: 'de' });
      await playEmbedded(true, proxy);
      await vi.waitFor(() => expect(cueList[0]?.text).toBe('Alpha (de)'));
      expect(tracks.getSubtitleTracks().map(item => item.active)).toEqual([false, true]);
      if (proxy) expect(probeMkvSubtitles).not.toHaveBeenCalled();
    });

    it.each([false, true])('does not translate a provisional sidecar before the saved MKV source (forced=%s)', async forced => {
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({
        off: false, name: forced ? 'Track 1' : 'Track 2', lang: 'l1', forced, translateTo: 'de',
      });
      tracks.applyNativeSubtitleSelection();
      await vi.waitFor(() => expect(cueList[0]?.text).toBe('Alpha'));
      expect(LlmService.runText).not.toHaveBeenCalled();
      tracks.inspectVod({ tracks: [{ ...embedded().track, name: forced ? 'Track 1' : 'Track 2', isForced: forced }] });
      tracks.inspectVod({ cues: [{ track: 2, offset: 1, start: 1, end: 2, text: 'Charlie' }] });
      await vi.waitFor(() => expect(cueList[0]?.text).toBe('Charlie (de)'));
      expect(vi.mocked(LlmService.runText).mock.calls.map(([task]) => task.user)).toEqual(['[1] Charlie']);
    });

    it('restores the selected MKV track rather than identical sidecar and embedded labels', async () => {
      const { track } = embedded();
      const sources = [track, { ...track, number: 3 }];
      const play = () => {
        tracks.inspectVod({ tracks: sources });
        tracks.inspectVod({ cues: [
          { track: 2, offset: 1, start: 1, end: 2, text: 'Charlie' },
          { track: 3, offset: 2, start: 1, end: 2, text: 'Delta' },
        ] });
      };
      vod = { ...vod, url: 'http://host/a.mkv' };
      tracks.resetForLoad();
      tracks.attachVod(vod, 'proxy');
      play();
      tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE + 2);
      tracks.translateSubtitles();
      await vi.waitFor(() => expect(cueList[0]?.text).toBe('Delta (de)'));
      const saved = vi.mocked(StorageService.setSubtitlePref).mock.calls.slice(-1)[0][1];
      tracks.stop();
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue(saved);
      tracks.resetForLoad();
      tracks.attachVod(vod, 'proxy');
      tracks.applyNativeSubtitleSelection();
      await vi.waitFor(() => expect(cueList[0]?.text).toBe('Alpha'));
      play();
      await vi.waitFor(() => expect(cueList[0]?.text).toBe('Delta (de)'));
      expect(vi.mocked(LlmService.runText).mock.calls.map(([task]) => task.user)).toEqual(['[1] Delta', '[1] Delta']);
    });

    it('does not send an ambiguous source from a legacy translation preference', async () => {
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 1', lang: 'l1', translateTo: 'de' });
      vod = { ...vod, url: 'http://host/a.mkv' };
      tracks.resetForLoad();
      tracks.attachVod(vod, 'proxy');
      tracks.applyNativeSubtitleSelection();
      await vi.waitFor(() => expect(cueList[0]?.text).toBe('Alpha'));
      tracks.inspectVod({ tracks: [embedded().track] });
      expect(tracks.getSubtitleTracks()).toHaveLength(2);
      expect(LlmService.runText).not.toHaveBeenCalled();
    });

    it.each(['disabled', 'proxy'] as const)('restores a unique legacy sidecar without an independent probe (%s)', async mode => {
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 1', lang: 'l1', translateTo: 'de' });
      vod = { ...vod, url: 'http://host/a.mkv' };
      tracks.resetForLoad();
      tracks.attachVod(vod, mode);
      tracks.applyNativeSubtitleSelection();
      if (mode === 'proxy') {
        await vi.waitFor(() => expect(cueList[0]?.text).toBe('Alpha'));
        tracks.inspectVod({ tracks: [] });
      }
      await vi.waitFor(() => expect(cueList[0]?.text).toBe('Alpha (de)'));
      expect(probeMkvSubtitles).not.toHaveBeenCalled();
    });

    it('remembers the forced source of an embedded translation', async () => {
      vod = vodRequest({ url: 'http://host/a.mkv' });
      tracks.resetForLoad();
      tracks.attachVod(vod, 'proxy');
      const { track } = embedded();
      const sources = [track, { ...track, number: 3, isForced: true }];
      tracks.inspectVod({ tracks: sources });
      tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE + 1);
      tracks.translateSubtitles();
      expect(StorageService.setSubtitlePref).toHaveBeenLastCalledWith(expect.any(String),
        expect.objectContaining({ forced: true, translateTo: 'de' }));
      const saved = vi.mocked(StorageService.setSubtitlePref).mock.calls.slice(-1)[0][1];
      expect(tracks.getSubtitleTracks().find(item => item.active)).toMatchObject({
        aiSource: 'Track 1 (Forced)', label: 'Track 1 (Forced) · AI translation (Deutsch)',
      });
      tracks.stop();
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue(saved);
      tracks.resetForLoad();
      tracks.attachVod(vod, 'proxy');
      tracks.inspectVod({ tracks: sources });
      tracks.inspectVod({ cues: [
        { track: 2, offset: 1, start: 1, end: 2, text: 'Alpha' },
        { track: 3, offset: 2, start: 1, end: 2, text: 'Bravo' },
      ] });
      await vi.waitFor(() => expect(cueList[0]?.text).toBe('Bravo (de)'));
    });

    it('translates indexed cues before the track finishes without changing the source', async () => {
      const found = await playEmbedded();
      tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE);
      await vi.waitFor(() => expect(cueList).toHaveLength(1));
      expect(tracks.subtitleTranslationLabel()).toBe('Translate to Deutsch');
      tracks.translateSubtitles();
      expect(cueList[0].text).toBe('Alpha');
      await vi.waitFor(() => expect(cueList[0].text).toBe('Alpha (de)'));
      expect(found.loaded[0].text).toBe('Alpha');
      expect(probeMkvSubtitles).toHaveBeenCalledOnce();
      expect(LlmService.runText).toHaveBeenCalledOnce();
      expect(tracks.subtitleTranslationLabel()).toBeNull();
      tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE);
      expect(cueList[0].text).toBe('Alpha');
      expect(found.focus).toHaveBeenCalledOnce();
      expect(found.pause).not.toHaveBeenCalled();
    });

    it('restores a saved translation as the embedded track arrives', async () => {
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 1', lang: 'l1', translateTo: 'de' });

      const found = await playEmbedded();

      await vi.waitFor(() => expect(found.focus).toHaveBeenCalled());
      await vi.waitFor(() => expect(cueList[0].text).toBe('Alpha (de)'));
      expect(tracks.getSubtitleTracks().map(item => item.active)).toEqual([false, true]);
      expect(vi.mocked(console.log).mock.calls.map(args => args.join(' ')).join('\n'))
        .toContain('event=subtitle.translate.restore outcome=restored target=de');
    });

    it('keeps the saved embedded source when AI is disabled', async () => {
      vi.mocked(LlmService.isReady).mockReturnValue(false);
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 1', lang: 'l1', translateTo: 'l2' });
      await playEmbedded();
      expect(cueList[0].text).toBe('Alpha');
      expect(tracks.subtitleTranslationLabel()).toBeNull();
      expect(LlmService.runText).not.toHaveBeenCalled();
    });

    it('retries a single skipped reply only when the viewer reselects the translation', async () => {
      await playEmbedded();
      vi.useFakeTimers();
      try {
        vi.mocked(LlmService.runText).mockResolvedValueOnce({ text: 'Invalid', cached: false });
        tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE);
        tracks.translateSubtitles();
        await vi.advanceTimersByTimeAsync(5000);
        expect(LlmService.runText).toHaveBeenCalledOnce();
        expect(cueList[0].text).toBe('Alpha');
        tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE + 1);
        await vi.advanceTimersByTimeAsync(1000);
        expect(cueList[0].text).toBe('Alpha (de)');
        expect(LlmService.runText).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('offers a retry after a failed embedded translation without losing the original', async () => {
      await playEmbedded();
      vi.mocked(LlmService.runText).mockRejectedValueOnce(new LlmError('http', 'HTTP 400', 400));
      tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE);
      tracks.translateSubtitles();
      await vi.waitFor(() => expect(tracks.subtitleTranslationLabel()).toBe('Translate to Deutsch'));
      expect(cueList[0].text).toBe('Alpha');
      tracks.translateSubtitles();
      await vi.waitFor(() => expect(cueList[0].text).toBe('Alpha (de)'));
      expect(tracks.getSubtitleTracks()).toHaveLength(2);
    });

    it('draws only timed ASS packets and translates dialogue without sending style or actor fields', async () => {
      vod = vodRequest({ url: 'http://host/a.mkv' });
      tracks.resetForLoad();
      tracks.attachVod(vod, 'proxy');
      assContents.length = 0;
      tracks.inspectVod({ tracks: [{ ...embedded().track, assHeader: '[Script Info]\nPlayResX: 640' }] });
      tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE);
      const cue = { track: 2, start: 1.25, end: 3.5, offset: 1 };
      const fields = 'Default,Actor,10,20,30,,';
      tracks.inspectVod({ cues: [
        { ...cue, text: '7,2,' + fields + '{\\i1}Alpha, Bravo' },
        { ...cue, offset: 2, text: '3,0,' + fields + '{\\p1}m 0 0 l 1 1' },
        { ...cue, offset: 3, text: '8,0,' + fields + '{\\k10}Charlie' },
        { ...cue, offset: 4, text: '9,0,' + fields + 'Bad\nDialogue: injected' },
        { ...cue, offset: 5, text: '10,0,Default,Actor, Extra,0,0,0,Banner;30,Line' },
        { ...cue, offset: 6, text: '11,0,' + fields + '{\\p1\\t(0,100,\\p0)}m 0 0 l 1 1 2 2' },
        { ...cue, offset: 7, text: '12,0,' + fields + '{\\p-1}m 0 0 l 1 1 2 2' },
        { ...cue, offset: 8, text: '13,0,' + fields + '{\\k-10}Delta' },
      ] });
      await vi.waitFor(() => expect(assContents).toHaveLength(1));
      expect(assContents[0]).toContain('Dialogue: 2,0:00:01.25,0:00:03.50,' + fields + '{\\i1}Alpha, Bravo');
      expect(assContents[0]).not.toContain('injected');
      const drops = vi.mocked(console.warn).mock.calls.map(args => args.join(' '))
        .filter(s => s.includes('event=vod.subtitle.render'));
      expect(drops).toEqual([expect.stringContaining('renderer=ass outcome=degraded reason=ass_packet')]);
      expect(drops[0]).not.toMatch(/Actor|Alpha|Bravo|injected/);
      expect(cueList).toEqual([]);
      tracks.translateSubtitles();
      await vi.waitFor(() => expect(assContents.at(-1)).toContain(fields + '{\\i1}Alpha, Bravo (de)'));
      expect(assContents.at(-1)).toContain('{\\k10}Charlie');
      expect(assContents.at(-1)).toContain('{\\p-1}m 0 0 l 1 1 2 2');
      expect(assContents.at(-1)).toContain('{\\k-10}Delta');
      expect(vi.mocked(LlmService.runText).mock.calls.map(([task]) => task.user)).toEqual(['[1] Alpha, Bravo']);
      expect(probeMkvSubtitles).not.toHaveBeenCalled();
      tracks.stop();
    });

    it('translates newly observed lines in place and stops sending when switched off', async () => {
      vod = vodRequest({ url: 'http://host/a.mkv' });
      tracks.resetForLoad();
      tracks.attachVod(vod, 'proxy');
      tracks.inspectVod({ tracks: [embedded().track] });
      tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE);
      tracks.translateSubtitles();
      expect(LlmService.runText).not.toHaveBeenCalled();
      const cue = { track: 2, offset: 1, start: 1, end: 3, text: 'Alpha' };
      tracks.inspectVod({ cues: [cue] });
      const original = cueList[0];
      tracks.setSubtitleOffset(1);
      await vi.waitFor(() => expect(original.text).toBe('Alpha (de)'));
      expect(cueList[0]).toBe(original);
      expect(original.startTime).toBe(2);
      tracks.inspectVod({ cues: [{ ...cue, offset: 2, start: 5, end: 6, text: 'Bravo' }] });
      await vi.waitFor(() => expect(cueList[1].text).toBe('Bravo (de)'));
      expect(vi.mocked(LlmService.runText).mock.calls.map(([task]) => task.user)).toEqual(['[1] Alpha', '[1] Bravo']);
      tracks.selectSubtitleTrack(-1);
      tracks.inspectVod({ cues: [{ ...cue, offset: 3, text: 'Charlie' }] });
      await Promise.resolve();
      expect(LlmService.runText).toHaveBeenCalledTimes(2);
      expect(cueList).toEqual([]);
      const events = vi.mocked(console.log).mock.calls.map(args => args.join(' '))
        .filter(line => line.includes('event=vod.subtitle.'));
      expect(events).toEqual(expect.arrayContaining([
        expect.stringContaining('event=vod.subtitle.tracks session=1 load=7 container=mkv source=proxy tracks=1 forced=0'),
        expect.stringContaining('reason=manual index=2001 format=utf8 embedded=1 forced=0 ai=1'),
        expect.stringContaining('reason=manual index=-1 format=off'),
      ]));
      expect(events.filter(line => line.includes('event=vod.subtitle.render'))).toEqual([
        expect.stringContaining('renderer=blink outcome=queued'),
      ]);
      expect(events.join(' ')).not.toMatch(/Track 1|Alpha|Bravo|Charlie|http:/);
    });
  });

  it('offers translation for a shown sidecar in another language while AI is ready', async () => {
    expect(tracks.subtitleTranslationLabel()).toBeNull();
    await showSource();
    expect(tracks.subtitleTranslationLabel()).toBe('Translate to Deutsch');

    vi.mocked(LlmService.isReady).mockReturnValue(false);
    expect(tracks.subtitleTranslationLabel()).toBeNull();

    vi.mocked(LlmService.isReady).mockReturnValue(true);
    vi.mocked(StorageService.getOnlineSubtitleConfig).mockReturnValue(config('l1'));
    expect(tracks.subtitleTranslationLabel()).toBeNull();
  });

  it('shows a translation entry, fills its cues, and remembers it by its source', async () => {
    await showSource();

    tracks.translateSubtitles();

    await vi.waitFor(() => expect(cueList.map(cue => cue.text)).toEqual(['Alpha (de)', 'Bravo (de)']));
    expect(tracks.getSubtitleTracks().map(item => [item.label, item.active, item.aiSource, item.aiCode])).toEqual([
      ['Track 1', false, undefined, undefined],
      ['Track 1 · AI translation (Deutsch)', true, 'Track 1', 'DE'],
    ]);
    expect(StorageService.setSubtitlePref).toHaveBeenLastCalledWith(
      'vod:x1:vod:10',
      { off: false, name: 'Track 1', lang: 'l1', translateTo: 'de', translationSourceId: 'text:1' },
    );
    expect(tracks.subtitleTranslationLabel()).toBeNull();
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());

    // Translating again picks the same entry instead of adding another.
    tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE);
    tracks.translateSubtitles();
    expect(tracks.getSubtitleTracks()).toHaveLength(2);
    expect(LlmService.runText).toHaveBeenCalledTimes(1);
  });

  it('sends only the words of a cue with markup and keeps its markup', async () => {
    const srt = '1\n00:00:01,000 --> 00:00:02,000\n{\\an8}<font color="#ffff00">Alpha</font> &amp; Bravo\n\n'
      + '2\n00:00:03,000 --> 00:00:04,000\nCharlie\n';
    vod = vodRequest({ subtitles: [{ id: '1', name: 'Track 1', lang: 'l1', url: '', text: srt }] });
    tracks.attachVod(vod);
    await showSource();

    tracks.translateSubtitles();

    await vi.waitFor(() => expect(cueList.map(cue => cue.text)).toEqual([
      '<font color="#ffff00">Alpha</font> &amp; Bravo (de)',
      'Charlie (de)',
    ]));
    expect((vi.mocked(LlmService.runText).mock.calls[0][0] as LlmTextTask).user).toBe('[1] Alpha<x1/> & Bravo\n[2] Charlie');
    await vi.waitFor(() => expect(vi.mocked(console.log).mock.calls.map(args => args.join(' ')).join('\n'))
      .toMatch(/event=subtitle\.translate\.done done=2 .* total=2 tags_dropped=0/));
  });

  it('restores a saved translation over its source', async () => {
    vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 1', lang: 'l1', translateTo: 'l2' });

    tracks.applyNativeSubtitleSelection();

    await vi.waitFor(() => expect(cueList.map(cue => cue.text)).toEqual(['Alpha (de)', 'Bravo (de)']));
    expect(tracks.getSubtitleTracks()[1]).toMatchObject({ index: VOD_SUBTITLE_BASE + 1, active: true });
    expect((vi.mocked(LlmService.runText).mock.calls[0][0] as LlmTextTask).system).toContain('into l2');
    expect(vi.mocked(console.log).mock.calls.map(args => args.join(' ')).join('\n'))
      .toMatch(/event=subtitle\.translate\.restore outcome=restored target=l2/);

    const restores = (): number => vi.mocked(console.log).mock.calls
      .filter(args => args.join(' ').indexOf('subtitle.translate.restore') >= 0).length;
    const reopen = async (reload: boolean): Promise<void> => {
      tracks.resetForLoad(reload);
      tracks.attachVod(vod);
      tracks.applyNativeSubtitleSelection();
      await vi.waitFor(() => expect(tracks.getSubtitleTracks()[1]).toMatchObject({ active: true }));
    };

    // A reload of the same item (e.g. a quality change) restores again but logs once;
    // opening the item again logs again.
    await reopen(true);
    expect(restores()).toBe(1);
    await reopen(false);
    expect(restores()).toBe(2);
  });

  it('waits for reauthorization when a locked movie loads subtitles in the background', async () => {
    const protects = vi.spyOn(ParentalControlService, 'protects').mockReturnValue(true);
    vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 1', lang: 'l1', translateTo: 'l2' });

    hidden = true;
    tracks.suspend();
    tracks.applyNativeSubtitleSelection();
    await vi.waitFor(() => expect(cueList.map(cue => cue.text)).toEqual(['Alpha', 'Bravo']));
    expect(LlmService.runText).not.toHaveBeenCalled();
    hidden = false;
    tracks.resumeVodTranslation();
    await vi.waitFor(() => expect(cueList.map(cue => cue.text)).toEqual(['Alpha (de)', 'Bravo (de)']));
    protects.mockRestore();
  });

  it('allows manual translation of a locked item without starting it on load', async () => {
    const protects = vi.spyOn(ParentalControlService, 'protects').mockReturnValue(true);
    await showSource();
    expect(LlmService.runText).not.toHaveBeenCalled();
    expect(tracks.subtitleTranslationLabel()).toBe('Translate to Deutsch');
    tracks.translateSubtitles();
    await vi.waitFor(() => expect(cueList.map(cue => cue.text)).toEqual(['Alpha (de)', 'Bravo (de)']));
    protects.mockRestore();
  });

  it('keeps the source when AI features are off', async () => {
    const protects = vi.spyOn(ParentalControlService, 'protects').mockReturnValue(true);
    vi.mocked(LlmService.isReady).mockReturnValue(false);
    vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 1', lang: 'l1', translateTo: 'l2' });

    tracks.applyNativeSubtitleSelection();

    await vi.waitFor(() => expect(cueList.map(cue => cue.text)).toEqual(['Alpha', 'Bravo']));
    expect(tracks.getSubtitleTracks()).toHaveLength(1);
    expect(LlmService.runText).not.toHaveBeenCalled();
    expect(vi.mocked(console.log).mock.calls.map(args => args.join(' ')).join('\n'))
      .toMatch(/event=subtitle\.translate\.restore outcome=ai_off target=l2/);
    protects.mockRestore();
  });

  it('names a translation picked from the list, and leaves Translate to the OSD and its progress', async () => {
    vi.mocked(LlmService.runText).mockImplementation(() => new Promise(() => {}));
    await showSource();
    vi.mocked(showToast).mockClear();
    tracks.translateSubtitles();
    expect(showToast).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(tracks.getSubtitleTracks()[1]).toMatchObject({ active: true, detail: '0%' }));
    expect(subtitleSummary(tracks.getSubtitleTracks())).toBe('Track 1 · AI translation (Deutsch) · 0% (2)');

    tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE);
    tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE + 1);

    expect(showToast).toHaveBeenLastCalledWith('Subtitles: Track 1 · AI translation (Deutsch)');
  });

  it('translates into a language from the list, keeping one entry per language', async () => {
    expect(tracks.subtitleTranslationLanguages()).toBeNull();
    await showSource();
    const languages = tracks.subtitleTranslationLanguages()!;
    // The default target first, then the Settings languages and the UI's, once each.
    expect(languages.map(language => language.code)).toEqual(
      ['de', 'en', 'zh-CN', 'zh-TW', 'es', 'fr', 'pt-BR', 'ru', 'ja', 'ko', 'it', 'pl', 'tr', 'uk']);
    expect(languages.find(language => language.code === 'fr')).toEqual({ code: 'fr', label: 'Français', active: false });

    tracks.translateSubtitles('fr');
    await vi.waitFor(() => expect(cueList.map(cue => cue.text)).toEqual(['Alpha (de)', 'Bravo (de)']));
    // The model is asked for the language picked, not the default.
    expect(vi.mocked(LlmService.runText).mock.calls.map(([task]) => task.system))
      .toEqual([expect.stringContaining('into French.')]);
    expect(tracks.subtitleTranslationLanguages()!.filter(language => language.active).map(language => language.code))
      .toEqual(['fr']);
    // From the French translation, the one-press row still offers the default.
    expect(tracks.subtitleTranslationLabel()).toBe('Translate to Deutsch');
    expect(StorageService.setSubtitlePref).toHaveBeenLastCalledWith(
      'vod:x1:vod:10', { off: false, name: 'Track 1', lang: 'l1', translateTo: 'fr', translationSourceId: 'text:1' });

    tracks.translateSubtitles();
    tracks.translateSubtitles('fr');
    tracks.translateSubtitles('de');
    expect(tracks.getSubtitleTracks().map(item => [item.label, item.active])).toEqual([
      ['Track 1', false],
      ['Track 1 · AI translation (Français)', false],
      ['Track 1 · AI translation (Deutsch)', true],
    ]);
    expect(tracks.subtitleTranslationLabel()).toBeNull();
  });

  it('leaves the source language out of the list', async () => {
    vod = vodRequest({ subtitles: [{ id: '1', name: 'Track 1', lang: 'fr', url: '', text: SRT }] });
    tracks.attachVod(vod);
    await showSource();
    expect(tracks.subtitleTranslationLanguages()!.map(language => language.code)).not.toContain('fr');
  });

  it('lists the other Chinese script for a Chinese source', async () => {
    vod = vodRequest({ subtitles: [{ id: '1', name: 'Track 1', lang: 'zh-TW', url: '', text: SRT }] });
    tracks.attachVod(vod);
    await showSource();
    const codes = tracks.subtitleTranslationLanguages()!.map(language => language.code);
    expect(codes).toContain('zh-CN');
    expect(codes).not.toContain('zh-TW');
  });

  it('shows a Portuguese UI language once, as the UI names it', async () => {
    vi.mocked(StorageService.getOnlineSubtitleConfig).mockReturnValue(config(''));
    setLocale('pt-BR');
    try {
      await showSource();
      const portuguese = tracks.subtitleTranslationLanguages()!.filter(language => language.code.startsWith('pt'));
      expect(portuguese).toEqual([{ code: 'pt-BR', label: 'Português (Brasil)', active: false }]);
      expect(tracks.subtitleTranslationLabel()).toContain('Português (Brasil)');
    } finally {
      setLocale('en');
    }
  });

  it('drops a reply for the previous item instead of writing it into the next one', async () => {
    const replies: Array<() => void> = [];
    vi.mocked(LlmService.runText).mockImplementation((task: LlmTextTask) => new Promise((resolve) => {
      replies.push(() => resolve({ text: task.user.split('\n').map(line => `${line} (de)`).join('\n'), cached: false }));
    }));
    await showSource();
    tracks.translateSubtitles();
    await vi.waitFor(() => expect(replies).toHaveLength(1));

    tracks.resetForLoad();
    vod = vodRequest({ itemId: '11', subtitles: [{ id: '2', name: 'Track 2', lang: 'l1', url: '', text: SRT }] });
    tracks.attachVod(vod);
    cueList.length = 0;
    await showSource();
    tracks.translateSubtitles();
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    onChanged.mockClear();

    replies[0]();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(cueList.map(cue => cue.text)).toEqual(['Alpha', 'Bravo']);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('offers to resume a translation that stopped, and resumes it', async () => {
    vi.mocked(LlmService.runText).mockRejectedValueOnce(new LlmError('http', 'HTTP 400', 400));
    await showSource();
    tracks.translateSubtitles();
    await vi.waitFor(() => expect(showToast).toHaveBeenLastCalledWith('Subtitle translation failed'));
    expect(tracks.subtitleTranslationLabel()).toBe('Translate to Deutsch');

    tracks.translateSubtitles();

    await vi.waitFor(() => expect(cueList.map(cue => cue.text)).toEqual(['Alpha (de)', 'Bravo (de)']));
    expect(tracks.getSubtitleTracks()).toHaveLength(2);
    expect(tracks.subtitleTranslationLabel()).toBeNull();
  });

  it('names an AI setup problem when the server refuses the key', async () => {
    vi.mocked(LlmService.runText).mockRejectedValueOnce(new LlmError('auth', 'HTTP 400', 400));
    await showSource();
    tracks.translateSubtitles();
    await vi.waitFor(() => expect(showToast).toHaveBeenLastCalledWith('AI setup problem. Translation paused.'));
  });

  it('lists a translation right after its source, keeping each entry\'s index', async () => {
    vod = vodRequest({ subtitles: [
      { id: '1', name: 'Track 1', lang: 'l1', url: '', text: SRT },
      { id: '2', name: 'Track 2', lang: 'l1', url: '', text: SRT },
    ] });
    tracks.attachVod(vod);
    await showSource();
    tracks.translateSubtitles();
    await vi.waitFor(() => expect(cueList.map(cue => cue.text)).toEqual(['Alpha (de)', 'Bravo (de)']));
    expect(tracks.getSubtitleTracks().map(item => [item.index, item.label])).toEqual([
      [VOD_SUBTITLE_BASE, 'Track 1'],
      [VOD_SUBTITLE_BASE + 2, 'Track 1 · AI translation (Deutsch)'],
      [VOD_SUBTITLE_BASE + 1, 'Track 2'],
    ]);
    tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE + 1);
    expect(tracks.getSubtitleTracks().find(item => item.active)?.label).toBe('Track 2');
  });

  it('stops translating when another subtitle is picked and reports a failure', async () => {
    let fail: (error: Error) => void = () => {};
    vi.mocked(LlmService.runText).mockImplementation((task: LlmTextTask) => new Promise((_, reject) => {
      fail = reject;
      task.signal?.addEventListener('abort', () => reject(new LlmError('cancelled', 'Request was cancelled')));
    }));
    await showSource();
    tracks.translateSubtitles();
    await vi.waitFor(() => expect(LlmService.runText).toHaveBeenCalled());
    const signal = (vi.mocked(LlmService.runText).mock.calls[0][0] as LlmTextTask).signal;

    tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE);
    expect(signal?.aborted).toBe(true);

    vi.mocked(showToast).mockClear();
    tracks.selectSubtitleTrack(VOD_SUBTITLE_BASE + 1);
    await vi.waitFor(() => expect(LlmService.runText).toHaveBeenCalledTimes(2));
    fail(new LlmError('cap', 'Daily cap reached'));
    await vi.waitFor(() => expect(showToast).toHaveBeenLastCalledWith('Daily AI limit reached. Translation paused.'));
  });

  describe('of an ASS sidecar', () => {
    const ASS = [
      '[Script Info]',
      'ScriptType: v4.00+',
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:01.00,0:00:02.00,Sign,,0,0,0,,{\\an8\\pos(320,40)}Bravo Store',
      'Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,I {\\i1}really{\\i0} mean {\\c&H0000FF&}it{\\c}.',
      'Comment: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,Alpha note',
    ].join('\n');
    const ass = { id: '2', name: 'Track 2', lang: 'l1', url: 'http://host/a.ass', text: ASS };
    const lastDrawn = (): string[] => assContents[assContents.length - 1].split('\n').slice(-3);

    beforeEach(() => {
      assContents.length = 0;
      vod = vodRequest({ subtitles: [ass] });
      tracks.attachVod(vod);
    });

    async function showAss(): Promise<void> {
      tracks.selectSubtitleTrack(ASS_SUBTITLE_BASE);
      await vi.waitFor(() => expect(assContents).toHaveLength(1));
    }

    it('translates the dialogue text, keeping its tags, and remembers it by its source', async () => {
      expect(tracks.subtitleTranslationLabel()).toBeNull();
      await showAss();
      expect(tracks.subtitleTranslationLabel()).toBe('Translate to Deutsch');

      tracks.translateSubtitles();

      await vi.waitFor(() => expect(lastDrawn()).toEqual([
        'Dialogue: 0,0:00:01.00,0:00:02.00,Sign,,0,0,0,,{\\an8\\pos(320,40)}Bravo Store (de)',
        'Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,I {\\i1}really{\\i0} mean {\\c&H0000FF&}it{\\c}. (de)',
        'Comment: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,Alpha note',
      ]));
      const task = vi.mocked(LlmService.runText).mock.calls[0][0] as LlmTextTask;
      expect(task.user).toBe('[1] Bravo Store\n[2] I <i>really</i> mean <x1/>it<x2/>.');
      expect(task.system).toContain('<x1/>');
      // The test video's renderer track lists first, as an in-container track would.
      expect(tracks.getSubtitleTracks().slice(1).map(item => [item.label, item.active, item.aiSource, item.aiCode])).toEqual([
        ['Track 2', false, undefined, undefined],
        ['Track 2 · AI translation (Deutsch)', true, 'Track 2', 'DE'],
      ]);
      expect(StorageService.setSubtitlePref).toHaveBeenLastCalledWith(
        'vod:x1:vod:10',
        { off: false, name: 'Track 2', lang: 'l1', translateTo: 'de', translationSourceId: 'ass:2' },
      );
      expect(vi.mocked(console.log).mock.calls.map(args => args.join(' ')).join('\n'))
        .toMatch(/event=subtitle\.translate\.start target=de lines=2 batches=1 remaining=1 resume=false format=ass skipped=0/);
      expect(tracks.subtitleTranslationLabel()).toBeNull();
    });

    it('parses a shown source once for its check and its translation', async () => {
      const parse = vi.spyOn(AssTranslationDoc, 'parse');
      await showAss();
      await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(1));
      tracks.translateSubtitles();
      await vi.waitFor(() => expect(lastDrawn()[0]).toMatch(/Bravo Store \(de\)$/));
      expect(parse).toHaveBeenCalledTimes(1);
      parse.mockRestore();
    });

    it('parses a shown source only once a translation could be offered', async () => {
      const parse = vi.spyOn(AssTranslationDoc, 'parse');
      vi.mocked(LlmService.isReady).mockReturnValue(false);
      await showAss();
      expect(tracks.subtitleTranslationLabel()).toBeNull();
      await Promise.resolve();
      expect(parse).not.toHaveBeenCalled();

      vi.mocked(LlmService.isReady).mockReturnValue(true);
      expect(tracks.subtitleTranslationLabel()).toBe('Translate to Deutsch');
      await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(1));
      parse.mockRestore();
    });

    it('restores a saved ASS translation over its source', async () => {
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 2', lang: 'l1', translateTo: 'l2' });

      tracks.applyNativeSubtitleSelection();

      await vi.waitFor(() => expect(lastDrawn()[0]).toMatch(/Bravo Store \(de\)$/));
      expect(tracks.getSubtitleTracks()[2]).toMatchObject({ index: ASS_SUBTITLE_BASE + 1, active: true });
    });

    it('shows the source for a saved translation of a file with nothing to translate', async () => {
      const text = ASS.split('\n').slice(0, 5).concat(
        'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\k20}Al{\\k30}pha',
        'Comment: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,Alpha note',
      ).join('\n');
      vod = vodRequest({ subtitles: [{ ...ass, text }] });
      tracks.attachVod(vod);
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 2', lang: 'l1', translateTo: 'l2' });

      tracks.applyNativeSubtitleSelection();

      await vi.waitFor(() => expect(tracks.getSubtitleTracks().slice(1)).toEqual([
        expect.objectContaining({ index: ASS_SUBTITLE_BASE, label: 'Track 2', active: true, aiSource: undefined }),
      ]));
      expect(assContents[assContents.length - 1]).toBe(text);
      expect(vi.mocked(console.log).mock.calls.map(args => args.join(' ')).join('\n'))
        .toMatch(/event=subtitle\.translate\.restore outcome=nothing_to_translate target=l2/);
      tracks.applyNativeSubtitleSelection();
      expect(tracks.getSubtitleTracks().slice(1)).toHaveLength(1);
      expect(LlmService.runText).not.toHaveBeenCalled();
      expect(StorageService.setSubtitlePref).not.toHaveBeenCalled();
    });

    it('resumes a stopped translation picked again while it shows', async () => {
      vi.mocked(LlmService.runText).mockRejectedValueOnce(new LlmError('auth', 'HTTP 401', 401));
      await showAss();
      tracks.translateSubtitles();
      await vi.waitFor(() => expect(showToast).toHaveBeenLastCalledWith('AI setup problem. Translation paused.'));
      expect(tracks.subtitleTranslationLabel()).toBe('Translate to Deutsch');

      tracks.translateSubtitles();

      await vi.waitFor(() => expect(lastDrawn()[0]).toMatch(/Bravo Store \(de\)$/));
      expect(tracks.subtitleTranslationLabel()).toBeNull();
    });

    it('draws a shown pick once when each new track re-applies it', async () => {
      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 2', lang: 'l1', translateTo: 'l2' });
      tracks.applyNativeSubtitleSelection();
      await vi.waitFor(() => expect(lastDrawn()[0]).toMatch(/Bravo Store \(de\)$/));
      const drawn = assContents.length;

      tracks.applyNativeSubtitleSelection();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(assContents).toHaveLength(drawn);

      vi.mocked(StorageService.getSubtitlePref).mockReturnValue({ off: false, name: 'Track 2', lang: 'l1' });
      tracks.selectSubtitleTrack(ASS_SUBTITLE_BASE);
      await vi.waitFor(() => expect(assContents).toHaveLength(drawn + 1));
      tracks.applyNativeSubtitleSelection();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(assContents).toHaveLength(drawn + 1);
    });

    it('offers no translation for a file with no events', async () => {
      vod = vodRequest({ subtitles: [{ ...ass, text: '[Script Info]\nTitle: Alpha\n' }] });
      tracks.attachVod(vod);
      await showAss();
      await vi.waitFor(() => expect(tracks.subtitleTranslationLabel()).toBeNull());
      tracks.translateSubtitles();
      expect(LlmService.runText).not.toHaveBeenCalled();
    });
  });
});
