// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi, type Mock } from 'vitest';

const { healthMock, playlistMock } = vi.hoisted(() => ({
  healthMock: {
    recordPlaybackFailure: vi.fn().mockResolvedValue(undefined),
    recordPlaybackSuccess: vi.fn().mockResolvedValue(false),
  },
  playlistMock: {
    channels: [] as unknown[],
    getByIndex: vi.fn(),
    indexOf: vi.fn(),
    resolveChannelKey: vi.fn(),
    getByGroup: vi.fn(),
  },
}));

// The DVR tests drive the window mechanics with minute-long windows, which
// the real five-minute floor would treat as a plain live buffer.
vi.mock('../config', async (importOriginal) => {
  const { CONFIG } = await importOriginal<typeof import('../config')>();
  return { CONFIG: { ...CONFIG, PLAYER: { ...CONFIG.PLAYER, DVR_MIN_WINDOW: 10 } } };
});
vi.mock('../services/playlist-service', () => ({ PlaylistService: playlistMock }));
vi.mock('../services/channel-health', () => ({ ChannelHealthService: healthMock }));
vi.mock('../services/epg-service', () => ({
  EpgService: {
    findChannelId: vi.fn(() => null as string | null), getNowPlaying: vi.fn(() => null as unknown),
    getProgrammeAt: vi.fn(() => null as unknown),
    getUpcoming: vi.fn(() => [] as unknown[]), getSourceUrl: () => null,
  },
}));
vi.mock('../services/storage-service', () => ({
  StorageService: {
    getVodProxy: vi.fn(() => false),
    getLastChannel: vi.fn(() => null), setLastChannel: vi.fn(),
    getLlmConfig: vi.fn(() => ({ enabled: false })),
    getSubtitlePref: vi.fn(), setSubtitlePref: vi.fn(),
    getAudioPref: vi.fn(), setAudioPref: vi.fn(),
    setResume: vi.fn(), clearResume: vi.fn(), setCatalogMark: vi.fn(), getResumeList: vi.fn(() => []), getResume: vi.fn(() => null),
    setResumePoint: vi.fn(() => false),
    removeWatchlist: vi.fn(),
    getPickedOnlineSub: vi.fn(), setPickedOnlineSub: vi.fn(),
    setCatchupProgress: vi.fn(), getCatchupProgress: vi.fn(), clearCatchupProgress: vi.fn(),
    getChannelResume: vi.fn(() => null), setChannelResume: vi.fn(),
    touchRecentlyWatchedLive: vi.fn(),
    getSubtitleOffset: vi.fn(() => 0), setSubtitleOffset: vi.fn(),
    getAspectRatio: vi.fn(() => 'auto'), setAspectRatio: vi.fn(),
    getChannelCycleMode: vi.fn(() => 'global'),
    getLiveReconnectAttempts: vi.fn(() => 3),
    getHeaderPlayback: vi.fn(() => 'off'),
    getVideoQuality: vi.fn(() => 'auto'),
    getQualityOverride: vi.fn(() => null),
    setQualityOverride: vi.fn(),
    getUpNextTiming: vi.fn(() => 'after'),
    getPlayerOsdTimeoutMs: vi.fn(() => 5000),
    getPlaylists: vi.fn(() => [{
      id: 'x',
      name: 'Account',
      url: 'http://host',
      source: 'xtream',
      xtream: { username: 'u1', password: 'p1', liveOutput: 'auto' },
    }]),
  },
}));
vi.mock('./toast', () => ({ showToast: vi.fn() }));
vi.mock('../services/media-probe', () => ({ probeMedia: vi.fn() }));
vi.mock('../services/subtitle-search/subtitle-search-service', () => ({
  subtitleSearchService: { isAvailable: () => false },
}));

import { Player } from './player';
import { PlayerPipeline } from './player-pipeline';
import { parseVariants } from '../utils/stream-info';
import { parseAudioRenditions } from '../utils/audio-tracks';
import { parseMpd } from '../parsers/mpd-manifest';
import { formatDuration, formatTime } from '../utils/time';
import { Focus } from '../navigation/focus-scope';
import { setInputMode } from '../navigation/input-mode';
import {
  containerMime,
  diagnosticStreamUrl,
  extFromUrl,
  sniffStreamContentType,
  streamMime,
  streamRouteKey,
  streamUrlMime,
} from '../utils/url';
import { StorageService } from '../services/storage-service';
import { t } from '../i18n';
import { showToast } from './toast';
import { probeMedia } from '../services/media-probe';
import * as proxy from '../services/proxy-service';
import * as mkv from '../services/mkv-embedded-subtitles';
import { CONFIG } from '../config';
import { KeyHandler } from '../navigation/key-handler';
import { channelKey } from '../utils/channel';
import { ParentalControlService } from '../services/parental-control';
import { groupKeyOf } from '../services/channel-customization';
import { guardedPlaying } from '../services/companion/companion-state';
import { VodSubtitles } from '../services/vod-subtitles';
import { HlsSubtitles } from '../services/hls-subtitles';
import { DashSubtitles } from '../services/dash-subtitles';
import { EpgService } from '../services/epg-service';
import { XtreamArchiveService } from '../services/xtream-archive';
import { noteConnectionLimit, resetConnectionLimits } from '../services/connection-limits';
import type { LiveDvrClock } from './live-dvr-clock';

const CHANNEL = {
  id: 'c1', name: 'Chan', logo: '', group: '', url: 'http://host/play/c1', extras: null,
  playlistIds: [], catchup: 'default', catchupSource: 'http://host/catchup/c1?start={utc}&end={utcend}', catchupDays: 7,
};
// Channel without catchupSource — catch-up progress must never be written.
const CHANNEL_NO_CATCHUP = {
  id: 'c2', name: 'NoCatchup', logo: '', group: '', url: 'http://host/play/c2', extras: null,
  playlistIds: [], catchupDays: 0,
};
const XTREAM_CHANNEL = {
  ...CHANNEL,
  catchup: 'xtream',
  catchupSource: 'http://host/timeshift/u1/p1/{duration}/{start}/42.ts',
  catchupAccountId: 'x',
  catchupStreamId: '42',
  catchupTimeZone: 'America/New_York',
};
const DERIVED_XTREAM_CHANNEL = {
  ...CHANNEL,
  url: 'https://stream-host/token/42',
  catchup: 'xtream',
  catchupSource: 'http://host/timeshift/u1/p1/{duration}/{start}/42.m3u8',
  catchupAccountId: 'x',
  catchupStreamId: '42',
  catchupTimeZone: 'America/New_York',
};
// 120-second catch-up programme.
const CATCHUP = { start: 1_000_000, end: 1_000_120, title: 'Prog', description: '', icon: '' };

// A stand-in <video> with controllable duration/currentTime — jsdom's real one
// reports duration NaN and ignores currentTime without a media source.
function fakeVideo(duration: number): HTMLVideoElement {
  let currentTime = 0;
  let src = '';
  let paused = false;
  const listeners: Record<string, Array<() => void>> = {};
  return {
    duration,
    get currentTime() { return currentTime; },
    set currentTime(t: number) { currentTime = t; },
    get paused() { return paused; },
    get src() { return src; },
    set src(v: string) { src = v; },
    classList: { add() {}, remove() {} },
    canPlayType: () => '',
    get currentSrc() { return src; },
    getAttribute: () => null,
    querySelector: () => null,
    play: () => { paused = false; return Promise.resolve(); },
    pause() { paused = true; },
    load() {}, removeAttribute() {}, appendChild() {}, set innerHTML(_: string) {},
    addEventListener(type: string, fn: () => void) { (listeners[type] ||= []).push(fn); },
    dispatchEvent(e: Event) { (listeners[e.type] || []).forEach((fn) => fn()); return true; },
  } as unknown as HTMLVideoElement;
}

// An AudioTrackList/TextTrackList stand-in whose add() fires `addtrack`.
function trackList<T>(items: T[]) {
  const listeners: Array<(e: { track: T }) => void> = [];
  const list = Object.assign(items.slice(), {
    addEventListener(_type: string, fn: (e: { track: T }) => void) { listeners.push(fn); },
    add(track: T) { list.push(track); listeners.forEach(fn => fn({ track })); },
  });
  return list;
}

const vodTrackEvents = (log: { mock: { calls: unknown[][] } }) => log.mock.calls
  .map(args => args.join(' ')).filter(text => text.includes('event=vod.tracks'));

function fakeAsyncSeekVideo(duration: number) {
  let currentTime = 0;
  let requestedTime = 0;
  const requestedTimes: number[] = [];
  let paused = false;
  let src = '';
  const listeners: Record<string, Array<() => void>> = {};
  const video = {
    duration,
    get currentTime() { return currentTime; },
    set currentTime(t: number) { requestedTime = t; requestedTimes.push(t); },
    get paused() { return paused; },
    get src() { return src; },
    set src(v: string) { src = v; },
    classList: { add() {}, remove() {} },
    canPlayType: () => '',
    get currentSrc() { return src; },
    getAttribute: () => null,
    querySelector: () => null,
    play: () => { paused = false; return Promise.resolve(); },
    pause() { paused = true; },
    load() {}, removeAttribute() {}, appendChild() {}, set innerHTML(_: string) {},
    addEventListener(type: string, fn: () => void) { (listeners[type] ||= []).push(fn); },
    dispatchEvent(e: Event) { (listeners[e.type] || []).forEach((fn) => fn()); return true; },
  };
  return {
    video: video as unknown as HTMLVideoElement,
    requestedTime: () => requestedTime,
    requestedTimes,
    advanceTo: (time: number) => {
      currentTime = time;
      video.dispatchEvent(new Event('timeupdate'));
    },
    settleSeek: (time = requestedTime) => {
      currentTime = time;
      video.dispatchEvent(new Event('seeked'));
    },
  };
}

// A live <video> stand-in: duration Infinity and a single seekable range (the DVR
// window), with a mutable window so tests can simulate it rolling forward.
function fakeLiveVideo(start: number, end: number, currentTime = 0) {
  let ct = currentTime;
  let paused = false;
  let src = '';
  let w = { start, end };
  const listeners: Record<string, Array<() => void>> = {};
  const video = {
    duration: Infinity,
    get currentTime() { return ct; },
    set currentTime(t: number) { ct = t; },
    get paused() { return paused; },
    get src() { return src; },
    set src(v: string) { src = v; },
    seekable: { length: 1, start: () => w.start, end: () => w.end },
    classList: { add() {}, remove() {} },
    canPlayType: () => '',
    get currentSrc() { return src; },
    getAttribute: () => null,
    querySelector: () => null,
    play: () => { paused = false; return Promise.resolve(); },
    pause() { paused = true; },
    load() {}, removeAttribute() {}, appendChild() {}, set innerHTML(_: string) {},
    addEventListener(type: string, fn: () => void) { (listeners[type] ||= []).push(fn); },
    dispatchEvent(e: Event) { (listeners[e.type] || []).forEach((fn) => fn()); return true; },
  };
  return {
    video: video as unknown as HTMLVideoElement,
    setWindow: (s: number, e: number) => { w = { start: s, end: e }; },
  };
}

let container: HTMLElement;
let player: Player;
let video: HTMLVideoElement;
let allowAutoRevealOsd: boolean;
let onHealthChanged: Mock<NonNullable<ConstructorParameters<typeof Player>[4]>>;

// The desktop path probes the stream's Content-Type before routing; stub it so
// tests stay offline and deterministic (HLS → hls.js fallback sets video.src).
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

beforeEach(() => {
  vi.useFakeTimers();
  resetConnectionLimits();
  vi.stubGlobal('fetch', vi.fn(async () => ({
    headers: { get: () => 'application/vnd.apple.mpegurl' },
    body: { cancel: async () => {} },
  })));
  document.body.innerHTML = '';
  container = document.createElement('div');
  const osd = document.createElement('div');
  osd.id = 'player-osd';
  container.appendChild(osd);
  document.body.appendChild(container);
  playlistMock.getByIndex.mockReturnValue(CHANNEL);
  playlistMock.indexOf.mockReturnValue(0);
  playlistMock.resolveChannelKey.mockReturnValue({ channel: CHANNEL, channelIndex: 0 });
  playlistMock.getByGroup.mockReturnValue([]);
  healthMock.recordPlaybackFailure.mockClear();
  healthMock.recordPlaybackSuccess.mockReset();
  healthMock.recordPlaybackSuccess.mockResolvedValue(false);
  vi.mocked(probeMedia).mockResolvedValue(null);
  allowAutoRevealOsd = true;
  onHealthChanged = vi.fn<NonNullable<ConstructorParameters<typeof Player>[4]>>();
  player = new Player(
    container,
    vi.fn(),
    undefined,
    () => allowAutoRevealOsd,
    onHealthChanged,
  );
  video = fakeVideo(120);
  player.init(video);
});
afterEach(() => {
  Focus.uninstall();
  setInputMode('pointer');
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const bar = () => container.querySelector('.osd-progress-bar') as HTMLElement;
// The remote's keys drive the player, as KeyHandler records a key press that
// follows another key.
const remoteKeys = () => { setInputMode('keys'); setInputMode('keys'); };
const elapsed = () => container.querySelector('.osd-time-current')!.textContent;
const commitSeek = () => vi.advanceTimersByTime(CONFIG.PLAYER.SEEK_COMMIT_DELAY);
const press = (action: 'left' | 'right', times: number) => {
  for (let i = 0; i < times; i++) player.handleAction(action);
};

describe('Player surround sound', () => {
  const audioList = () => {
    const tracks = Object.assign(new EventTarget(), { length: 0 });
    Object.defineProperty(video, 'audioTracks', { value: tracks });
    player.init(video);
    return tracks;
  };

  it('refreshes late native tracks and removals without a change event', () => {
    const tracks = audioList();
    const track = vi.spyOn(PlayerPipeline.prototype, 'umsAudioTrack');
    onTestFinished(() => { track.mockRestore(); });
    player.play(0);
    track.mockReturnValue({ index: 0, language: '', selected: true, codec: 'ac3', channels: 6 });
    tracks.dispatchEvent(new Event('addtrack'));
    expect(container.textContent).toContain('5.1');
    track.mockReturnValue(undefined);
    tracks.dispatchEvent(new Event('removetrack'));
    expect(container.textContent).not.toContain('5.1');
  });

  it('keeps the resync message when audio metadata and track events arrive', () => {
    const tracks = audioList();
    player.play(0, CATCHUP);
    player.resyncAV();
    expect(container.textContent).toContain('Resyncing');
    player['pipeline']['callbacks'].onStreamInfoChanged?.();
    tracks.dispatchEvent(new Event('change'));
    tracks.dispatchEvent(new Event('addtrack'));
    tracks.dispatchEvent(new Event('removetrack'));
    expect(container.textContent).toContain('Resyncing');
  });

  it('follows the current UMS codec and drops the layout when switching to stereo', () => {
    const track = vi.spyOn(PlayerPipeline.prototype, 'umsAudioTrack');
    onTestFinished(() => { track.mockRestore(); });
    const audioTracks = audioList();
    Object.assign(video, { videoWidth: 1920, videoHeight: 1080 });
    const active = { index: 0, language: '', selected: true };
    track.mockReturnValue({ ...active, codec: 'eac3', channels: 6 });
    player.play(0);
    player['pipeline']['callbacks'].onManifest({
      variants: [{ width: 1920, height: 1080, videoCodec: '', videoRange: '', frameRate: 0,
        audioCodec: 'ec-3', atmos: true }],
      audio: [], subtitles: [], closedCaptions: [], masterUrl: 'http://host/a', qualityTiers: [],
    });
    audioTracks.dispatchEvent(new Event('change'));
    const pills = () => Array.from(container.querySelectorAll('.si-pill'), el => el.textContent);
    expect(pills()).toEqual(['Dolby Digital+ Atmos 5.1']);
    track.mockReturnValue({ ...active, codec: 'aac', channels: 2 });
    audioTracks.dispatchEvent(new Event('change'));
    expect(pills()).toEqual(['AAC']);
  });

  it('only shows Atmos for the active JOC rendition within a mixed E-AC-3 group', () => {
    const tracks = Object.assign(new EventTarget(), {
      0: { enabled: true, language: 'l1' }, 1: { enabled: false, language: 'l2' }, length: 2,
    });
    Object.defineProperty(video, 'audioTracks', { value: tracks });
    Object.assign(video, { videoWidth: 1920, videoHeight: 1080 });
    player.init(video);
    player.play(0);
    const variants = parseVariants([
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Track 1",LANGUAGE="l1",CHANNELS="16/JOC"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Track 2",LANGUAGE="l2",CHANNELS="2"',
      '#EXT-X-STREAM-INF:RESOLUTION=1920x1080,CODECS="ec-3",AUDIO="a"',
      'v.m3u8',
    ].join('\n'));
    player['pipeline']['callbacks'].onManifest({
      variants, audio: [], subtitles: [], closedCaptions: [], masterUrl: 'http://host/a', qualityTiers: [],
    });
    const codec = () => container.querySelector('.si-audio-codec')?.textContent;
    tracks.dispatchEvent(new Event('change'));
    expect(codec()).toBe('Dolby Digital+ Atmos');
    tracks[0].enabled = false;
    tracks[1].enabled = true;
    tracks.dispatchEvent(new Event('change'));
    expect(codec()).toBe('Dolby Digital+');
    tracks[0].enabled = true;
    tracks.length = 1;
    tracks.dispatchEvent(new Event('removetrack'));
    expect(codec()).toBe('Dolby Digital+');
  });

  it.each(['HLS', 'DASH'])('follows the selected Luna %s rendition without video variants', format => {
    player.play(0);
    const pipeline = player['pipeline'];
    const tracks = [
      { index: 0, language: 'l2', selected: true, codec: 'eac3' },
      { index: 1, language: 'l1', selected: false, codec: 'eac3' },
    ];
    vi.spyOn(pipeline, 'isLunaActive').mockReturnValue(true);
    vi.spyOn(pipeline, 'lunaAudioTracks').mockReturnValue(tracks);
    vi.spyOn(pipeline, 'umsAudioTrack').mockImplementation(() => tracks.find(track => track.selected));
    const audio = format === 'DASH' ? parseMpd(`<MPD><Period>
      <AdaptationSet contentType="audio" lang="l1" codecs="ec-3">
        <SupplementalProperty schemeIdUri="urn:dolby:audio" value="JOC"/>
        <Representation id="a1"/>
      </AdaptationSet>
      <AdaptationSet contentType="audio" lang="l2" codecs="ec-3"><Representation id="a2"/></AdaptationSet>
    </Period></MPD>`).audio : parseAudioRenditions([
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Track 1",LANGUAGE="l1",CHANNELS="16/JOC"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Track 2",LANGUAGE="l2",CHANNELS="2"',
    ].join('\n'));
    pipeline['callbacks'].onManifest({
      variants: [], audio, subtitles: [], closedCaptions: [], masterUrl: '', qualityTiers: [],
    });
    const codec = () => container.querySelector('.si-audio-codec')?.textContent;
    pipeline['callbacks'].onAudioTracksUpdated();
    expect(codec()).toBe('Dolby Digital+');
    tracks[0].selected = false;
    tracks[1].selected = true;
    pipeline['callbacks'].onAudioTracksUpdated();
    expect(codec()).toBe('Dolby Digital+ Atmos');
    tracks[1].codec = '';
    pipeline['callbacks'].onAudioTracksUpdated();
    expect(codec()).toBe('Atmos');
    tracks[1].codec = 'eac3';
    tracks[0].selected = true;
    tracks[1].selected = false;
    pipeline['callbacks'].onAudioTracksUpdated();
    expect(codec()).toBe('Dolby Digital+');
  });

  it.each([
    ['regional language conflict', 'l1-A', 'l1-B', ''],
    ['conflicting variants', 'l1', 'l1', '#EXT-X-STREAM-INF:RESOLUTION=1920x1080,CODECS="ec-3",AUDIO="b"'],
  ])('omits Atmos for a %s', (_case, declared, active, other) => {
    const tracks = Object.assign(new EventTarget(), {
      0: { enabled: true, language: active }, 1: { enabled: false, language: '' }, length: 2,
    });
    Object.defineProperty(video, 'audioTracks', { value: tracks });
    Object.assign(video, { videoWidth: 1920, videoHeight: 1080 });
    player.init(video);
    player.play(0);
    const variants = parseVariants([
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="${declared}",CHANNELS="16/JOC"`,
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="${other ? 'b' : 'a'}",LANGUAGE="l1-B",CHANNELS="2"`,
      '#EXT-X-STREAM-INF:RESOLUTION=1920x1080,CODECS="ec-3",AUDIO="a"',
      'v.m3u8', other, 'w.m3u8',
    ].join('\n'));
    player['pipeline']['callbacks'].onManifest({
      variants, audio: [], subtitles: [], closedCaptions: [], masterUrl: '', qualityTiers: [],
    });
    tracks.dispatchEvent(new Event('change'));
    expect(container.querySelector('.si-audio-codec')?.textContent).toBe('Dolby Digital+');
  });

  it('shows the active MSE layout without treating JOC objects as channels', () => {
    const stream = vi.spyOn(PlayerPipeline.prototype, 'streamInfo');
    onTestFinished(() => { stream.mockRestore(); });
    const info = { videoCodec: '', videoRange: '', frameRate: 0, audioCodec: 'ec-3' };
    stream.mockReturnValue({ ...info, audioChannels: '8' });
    player.play(0);
    const text = () => container.querySelector('.osd-stream-info')?.textContent?.trim();
    expect(text()).toBe('Dolby Digital+ 7.1');
    stream.mockReturnValue({ ...info, audioCodec: '', audioChannels: '8' });
    player['pipeline']['callbacks'].onStreamInfoChanged?.();
    expect(container.querySelector('.si-audio-codec')?.textContent).toBe('7.1');
    stream.mockReturnValue({ ...info, audioChannels: '6/JOC' });
    player['pipeline']['callbacks'].onStreamInfoChanged?.();
    expect(text()).toBe('Dolby Digital+ Atmos');
  });
});

describe('Player authorization gates', () => {
  it('defers live playback until the authorizer runs the action', () => {
    let deferred: (() => void) | null = null;
    const authorize = vi.fn((_channel, action: () => void) => {
      deferred = action;
      return false;
    });
    player = new Player(
      container,
      vi.fn(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      authorize,
    );
    player.init(video);

    player.play(0);

    expect(authorize).toHaveBeenCalledWith(CHANNEL, expect.any(Function), false);
    expect(player.getCurrentChannel()).toBeNull();
    expect(deferred).not.toBeNull();
    (deferred as unknown as () => void)();
    expect(player.getCurrentChannel()).toBe(CHANNEL);
  });

  it('asks again before resuming a live channel after the app was hidden', () => {
    let allowed = true;
    let deferred: (() => void) | null = null;
    const onBack = vi.fn();
    const authorize = vi.fn((_channel, action: () => void) => {
      if (allowed) { action(); return true; }
      deferred = action;
      return false;
    });
    player = new Player(
      container, onBack, undefined, undefined, undefined, undefined, undefined, authorize,
    );
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const el = document.createElement('video');
    Object.defineProperty(el, 'paused', { get: () => false, configurable: true });
    container.appendChild(el);
    player.init(el);
    player.play(0);
    player.suspend();
    allowed = false;

    player.resume();

    expect(onBack).toHaveBeenCalledTimes(1);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(container.classList.contains('hidden')).toBe(true);
    (deferred as unknown as () => void)();
    expect(container.classList.contains('hidden')).toBe(false);
  });
});

describe('Player pointer OSD reveal', () => {
  it('does not reveal a hidden OSD while a player overlay is open', () => {
    player.hideOSD();
    allowAutoRevealOsd = false;

    container.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));

    expect(container.querySelector('#player-osd')?.classList.contains('hidden')).toBe(true);
  });

  it('keeps an already visible OSD visible while a player overlay is open', () => {
    player.showOSD();
    allowAutoRevealOsd = false;

    container.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));

    expect(container.querySelector('#player-osd')?.classList.contains('hidden')).toBe(false);
  });
});

describe('Player catch-up seeking', () => {
  beforeEach(() => player.play(0, CATCHUP)); // catch-up → OSD shown, seekable

  it('keeps the OSD button and timeout in sync when the media changes pause state', () => {
    const button = () => container.querySelector('[data-playpause]')!;
    video.pause();
    player.showOSD();
    const playIcon = button().querySelector('path')!.getAttribute('d');
    void video.play();
    video.dispatchEvent(new Event('playing'));
    expect(button().getAttribute('aria-label')).toBe(t('player.pause'));
    expect(button().querySelector('path')!.getAttribute('d')).not.toBe(playIcon);
    video.pause();
    video.dispatchEvent(new Event('pause'));
    expect(button().getAttribute('aria-label')).toBe(t('player.play'));
    expect(button().querySelector('path')!.getAttribute('d')).toBe(playIcon);
    vi.advanceTimersByTime(StorageService.getPlayerOsdTimeoutMs());
    expect(player['osd'].isVisible()).toBe(true);
    void video.play();
    video.dispatchEvent(new Event('play'));
    expect(button().getAttribute('aria-label')).toBe(t('player.pause'));
  });

  it('only offers selectable tracks or subtitle search in the OSD', () => {
    const first = { index: 0, label: 'Track 1', active: true };
    const second = { index: 1, label: 'Track 2', active: false };
    const unavailable = { ...second, available: false };
    const audio = vi.spyOn(player, 'getAudioTracks').mockReturnValue([first, unavailable]);
    const subtitles = vi.spyOn(player, 'getSubtitleTracks').mockReturnValue([unavailable]);
    const search = vi.spyOn(player, 'subtitleSearchAvailable').mockReturnValue(false);
    const shortcut = (name: string) => container.querySelector<HTMLButtonElement>(`[data-osd-menu="${name}"]`)!;
    player.showOSD();
    expect(shortcut('audio').disabled).toBe(true);
    expect(shortcut('subtitles').disabled).toBe(true);
    audio.mockReturnValue([first, second]);
    subtitles.mockReturnValue([second]);
    player.refreshOsd();
    expect(shortcut('audio').disabled).toBe(false);
    expect(shortcut('subtitles').disabled).toBe(false);
    subtitles.mockReturnValue([]);
    search.mockReturnValue(true);
    player.refreshOsd();
    expect(shortcut('subtitles').disabled).toBe(false);
  });

  it('renders a seek bar showing the playback position and total', () => {
    expect(container.querySelector('[data-seekbar]')).not.toBeNull();
    expect(elapsed()).toBe('0:00');
    expect(container.querySelector('.osd-time-end')!.textContent).toBe('2:00');
    expect(player.canSeek()).toBe(true);
  });

  it('Left/Right move a pending target that is applied once the presses stop', () => {
    press('right', 3); // a 2-minute programme caps each step at 10s
    expect(video.currentTime).toBe(0);
    expect(elapsed()).toBe('0:00');
    expect(container.querySelector('.osd-scrub-time')!.textContent).toBe('0:30');
    expect(container.querySelector('.osd-scrub-delta')!.textContent).toBe('+0:30');

    commitSeek();
    expect(video.currentTime).toBe(30);
    expect(bar().style.width).toBe('25%');
    expect(elapsed()).toBe('0:30');
    expect(container.querySelector('[data-scrub]')).toBeNull();

    player.handleAction('left');
    commitSeek();
    expect(video.currentTime).toBe(20);
  });

  it('OK applies a pending target at once; Back drops it', () => {
    press('right', 2);
    player.handleAction('select');
    expect(video.currentTime).toBe(20);
    expect(video.paused).toBe(false);

    press('right', 2);
    expect(player.cancelScrub()).toBe(true);
    commitSeek();
    expect(video.currentTime).toBe(20);
    expect(container.querySelector('[data-scrub]')).toBeNull();
    expect(player.cancelScrub()).toBe(false);
  });

  it('accumulates repeated seeks while the native position is still stale', () => {
    const asyncVideo = fakeAsyncSeekVideo(120);
    video = asyncVideo.video;
    player.init(video);
    player.play(0, CATCHUP);

    press('right', 3);
    commitSeek();
    expect(asyncVideo.requestedTime()).toBe(30);
    expect(elapsed()).toBe('0:30');

    video.dispatchEvent(new Event('timeupdate'));
    expect(elapsed()).toBe('0:30');

    press('right', 3);
    commitSeek();
    expect(asyncVideo.requestedTime()).toBe(60);
    expect(bar().style.width).toBe('50%');
    expect(elapsed()).toBe('1:00');

    video.dispatchEvent(new Event('timeupdate'));
    expect(elapsed()).toBe('1:00');
    asyncVideo.settleSeek(30);
    expect(asyncVideo.requestedTimes).toEqual([30, 60, 60]);
    expect(elapsed()).toBe('1:00');

    asyncVideo.settleSeek(60);
    expect(elapsed()).toBe('1:00');
  });

  it('clamps seeks to [0, duration]', () => {
    player.handleAction('left'); // 0 - 10 → 0
    commitSeek();
    expect(video.currentTime).toBe(0);
    press('right', 15); // 150 → stops short of the end
    commitSeek();
    expect(video.currentTime).toBe(120 - CONFIG.PLAYER.SEEK_END_PAD);
  });

  const stubBar = () => {
    const seekbar = container.querySelector('[data-seekbar]') as HTMLElement;
    seekbar.getBoundingClientRect = () => ({ left: 0, right: 1000, width: 1000, top: 0, bottom: 36 }) as DOMRect;
  };

  it('a pointer release over the bar seeks to that fraction of the duration', () => {
    stubBar();
    container.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 750, clientY: 18 }));
    expect(video.currentTime).toBe(90); // 0.75 * 120
  });

  it('OK while the cursor is over the bar seeks to the pointer position', () => {
    stubBar();
    container.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 250, clientY: 18 }));
    player.handleAction('select');
    expect(video.currentTime).toBe(30); // 0.25 * 120
  });

  it('forgets the seek pointer when the OSD times out before two OK presses', () => {
    stubBar();
    container.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 750, clientY: 18 }));
    vi.advanceTimersByTime(CONFIG.PLAYER.DEFAULT_PLAYER_OSD_TIMEOUT_MS);
    expect(player.canSeek()).toBe(false);
    player.handleAction('select');
    stubBar();
    player.handleAction('select');
    expect(video.currentTime).toBe(0);
    expect(video.paused).toBe(true);
  });

  it('OK away from the bar pauses playback instead of seeking', () => {
    stubBar();
    container.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 250, clientY: 500 })); // off the bar
    player.handleAction('select');
    expect(video.currentTime).toBe(0); // not seeked
    expect(video.paused).toBe(true); // paused instead
  });

  it('a d-pad press clears the cursor so OK pauses instead of seeking', () => {
    stubBar();
    container.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 250, clientY: 18 }));
    player.handleAction('right'); // d-pad seek clears the tracked cursor
    commitSeek();
    expect(video.currentTime).toBe(10);
    player.handleAction('select');
    expect(video.paused).toBe(true); // paused (cursor cleared), not seeked to the stale pointer
  });

  it('Back drops a stale cursor, so OK resumes rather than seeking to it', () => {
    stubBar();
    player.handleAction('pause');
    container.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 250, clientY: 18 }));
    remoteKeys();
    expect(player.hideOsdForBack()).toBe(true);
    player.handleAction('select'); // shows the OSD
    expect(player.canSeek()).toBe(true);
    player.handleAction('select');
    expect(video.paused).toBe(false); // resumed
    expect(video.currentTime).toBe(0); // not seeked to the stale cursor
  });

  it('is no longer seekable once the OSD hides', () => {
    player.hideOSD();
    expect(player.canSeek()).toBe(false);
  });
});

describe('Player scrubbing', () => {
  const FLUSSONIC_CHANNEL = {
    ...CHANNEL,
    catchup: 'flussonic',
    catchupSource: 'http://host/g1/c1/archive-{utc}-3600.m3u8?token=t1',
  };
  const HOUR_CATCHUP = { ...CATCHUP, end: CATCHUP.start + 3600 };

  it('steps grow while one direction is held and restart on reversal', () => {
    video = fakeVideo(3600);
    player.init(video);
    player.play(0, HOUR_CATCHUP);
    press('right', 4); // key repeat within one hold tier: 4 × 10
    expect(container.querySelector('.osd-scrub-time')!.textContent).toBe('0:40');
    vi.advanceTimersByTime(CONFIG.PLAYER.SEEK_STEP_HOLD);
    player.handleAction('right'); // +30
    vi.advanceTimersByTime(CONFIG.PLAYER.SEEK_STEP_HOLD);
    player.handleAction('right'); // +60
    expect(container.querySelector('.osd-scrub-time')!.textContent).toBe('2:10');
    player.handleAction('left'); // reversal: back to the 10s step
    commitSeek();
    expect(video.currentTime).toBe(120);
  });

  it('requests the Flussonic frame for the target wall-clock time', () => {
    const srcs: string[] = [];
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(value: string) { srcs.push(value); }
    });
    playlistMock.getByIndex.mockReturnValue(FLUSSONIC_CHANNEL);
    video = fakeVideo(3600);
    player.init(video);
    player.play(0, HOUR_CATCHUP);
    press('right', 4);
    vi.advanceTimersByTime(CONFIG.PLAYER.SEEK_PREVIEW_DEBOUNCE);
    expect(srcs).toEqual([`http://host/g1/c1/${HOUR_CATCHUP.start + 40}-preview.jpg?token=t1`]);
  });

  it('logs where each seek came from and where it landed', () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    const seeks = () => info.mock.calls.map(call => call.join(' ')).filter(line => /event=seek\.(commit|cancel)/.test(line));
    video = fakeVideo(3600);
    player.init(video);
    player.play(0, HOUR_CATCHUP);
    press('right', 2);
    vi.advanceTimersByTime(CONFIG.PLAYER.SEEK_COMMIT_DELAY);
    press('right', 1);
    player.handleAction('select');
    press('left', 1);
    expect(player.cancelScrub()).toBe(true);
    const seekbar = container.querySelector('[data-seekbar]') as HTMLElement;
    seekbar.getBoundingClientRect = () => ({ left: 0, right: 1000, width: 1000, top: 0, bottom: 36 }) as DOMRect;
    expect(player['osd'].seekAtPointer(250, 18)).toBe(true);
    expect(seeks()).toEqual([
      '[Player] Seek event=seek.commit via=timer kind=catchup from=0 to=20',
      '[Player] Seek event=seek.commit via=ok kind=catchup from=20 to=30',
      '[Player] Seek canceled event=seek.cancel via=back kind=catchup from=30 to=20',
      '[Player] Seek event=seek.commit via=pointer kind=catchup from=30 to=900',
    ]);
    info.mockRestore();
  });

  it('previews the hovered seek-bar spot without seeking', () => {
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { fn(0); return 1; });
    player.play(0, CATCHUP);
    const seekbar = container.querySelector('[data-seekbar]') as HTMLElement;
    seekbar.getBoundingClientRect = () => ({ left: 0, right: 1000, width: 1000, top: 0, bottom: 36 }) as DOMRect;
    container.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 500, clientY: 18 }));
    expect(container.querySelector('.osd-scrub-time')!.textContent).toBe('1:00');
    expect(container.querySelector('.osd-scrub-delta')).toBeNull();
    expect(video.currentTime).toBe(0);
    player.handleAction('right'); // keys drop the pointer's preview
    expect(container.querySelector('.osd-scrub-time')!.textContent).toBe('0:10');
  });

  it('drops the hovered preview frame when the OSD hides', () => {
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { fn(0); return 1; });
    player.play(0, CATCHUP);
    const preview = (player as unknown as { preview: { thumbnailAt(t: number | null): unknown } }).preview;
    const lookup = vi.spyOn(preview, 'thumbnailAt');
    const seekbar = container.querySelector('[data-seekbar]') as HTMLElement;
    seekbar.getBoundingClientRect = () => ({ left: 0, right: 1000, width: 1000, top: 0, bottom: 36 }) as DOMRect;
    container.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 500, clientY: 18 }));
    expect(lookup).toHaveBeenLastCalledWith(60);
    player.hideOSD();
    expect(lookup).toHaveBeenLastCalledWith(null);
  });

  it('applies a pending target without re-showing an OSD hidden meanwhile', () => {
    player.play(0, CATCHUP);
    press('right', 3);
    player.hideOSD();
    commitSeek();
    expect(video.currentTime).toBe(30);
    expect(container.querySelector('#player-osd')!.classList.contains('hidden')).toBe(true);
  });

  it('drops a pending target when playback shrinks into the live preview', () => {
    player.play(0, CATCHUP);
    press('right', 3);
    player.enterLivePreview();
    commitSeek();
    expect(video.currentTime).toBe(0);
  });

  it('drops a pending target when suspend swaps the video element', () => {
    player.play(0, CATCHUP);
    Object.defineProperty(video, 'parentNode', { value: { replaceChild() {} } });
    press('right', 3);
    player.suspend();
    expect(container.querySelector('.osd-scrub-time')).toBeNull();
  });
});

describe('Player Rewind and Fast-forward', () => {
  const MOVIE_FILE = { ...CHANNEL_NO_CATCHUP, catchup: '', catchupSource: '', url: 'http://host/movies/m1.mkv' };

  it.each([
    ['a movie', () => player.playVod({
      kind: 'vod', accountId: 'x1', itemId: 'm1', title: 'Movie One', poster: '',
      url: 'http://host/m1.mp4', subtitles: [], resumeSecs: 0, onBack: vi.fn(),
    })],
    ['a program that has ended', () => player.play(0, CATCHUP)],
    ['a movie file in a playlist', () => {
      playlistMock.getByIndex.mockReturnValue(MOVIE_FILE);
      player.play(0);
    }],
  ])('step through %s, also with the OSD hidden', (_label, start) => {
    start();
    player.hideOSD();
    player.handleAction('fast_forward');
    player.handleAction('fast_forward');
    expect(container.querySelector('#player-osd')!.classList.contains('hidden')).toBe(false);
    expect(container.querySelector('.osd-scrub-time')!.textContent).toBe('0:20');
    commitSeek();
    expect(video.currentTime).toBe(20);

    player.hideOSD();
    player.handleAction('rewind');
    commitSeek();
    expect(video.currentTime).toBe(10);

    // The menu or the channel list is open.
    player.hideOSD();
    allowAutoRevealOsd = false;
    player.handleAction('rewind');
    commitSeek();
    expect(video.currentTime).toBe(10);
    expect(container.querySelector('#player-osd')!.classList.contains('hidden')).toBe(true);
  });
});

describe('Player catch-up pause/play', () => {
  beforeEach(() => player.play(0, CATCHUP)); // catch-up → OSD shown, finite duration

  it('does not offer playback speed for native HLS catch-up', () => {
    expect(player.getPlaybackRateState()).toEqual({ available: false, rate: 1 });
  });

  it('renders a play/pause control', () => {
    expect(container.querySelector('[data-playpause]')).not.toBeNull();
  });

  it('OK (OSD up, cursor off the bar) pauses then resumes playback', () => {
    expect(video.paused).toBe(false);
    player.handleAction('select'); // OSD up + catch-up → pause
    expect(video.paused).toBe(true);
    player.handleAction('select'); // resume
    expect(video.paused).toBe(false);
  });

  it('the pause/play remote keys toggle playback', () => {
    player.handleAction('pause');
    expect(video.paused).toBe(true);
    player.handleAction('play');
    expect(video.paused).toBe(false);
  });

  it('lets Back hide the OSD without resuming paused playback', () => {
    remoteKeys();
    player.handleAction('select'); // pauses
    expect(video.paused).toBe(true);
    expect(player.hideOsdForBack()).toBe(true);
    expect(video.paused).toBe(true);
    expect(player.canSeek()).toBe(false); // Right opens the menu
    vi.advanceTimersByTime(60_000);
    expect(container.querySelector('#player-osd')!.classList.contains('hidden')).toBe(true);
  });

  it('hides visible playback info even if the pipeline changed the pause state', () => {
    remoteKeys();
    player.handleAction('pause');
    video.play();
    video.dispatchEvent(new Event('play'));
    video.pause();
    video.dispatchEvent(new Event('pause'));
    expect(container.querySelector('#player-osd')!.classList.contains('hidden')).toBe(false);
    expect(player.hideOsdForBack()).toBe(true);
  });

  it('keeps a user re-pause when the resume\'s `play` event arrives after it', () => {
    remoteKeys();
    player.handleAction('pause');
    player.handleAction('play');
    player.handleAction('pause');
    video.dispatchEvent(new Event('play'));
    expect(player.hideOsdForBack()).toBe(true);
  });

  // The control is driven from click by coordinates — mirror the live DVR
  // play/pause test.
  it('a pointer click on the play/pause control pauses playback', () => {
    const btn = container.querySelector('[data-playpause]') as HTMLElement;
    btn.getBoundingClientRect = () => ({ left: 10, right: 42, width: 32, top: 0, bottom: 32 }) as DOMRect;
    container.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 26, clientY: 16 }));
    expect(video.paused).toBe(true);
  });

  it('resyncAV seeks backward by RESYNC_SEEK_BACK to force a pipeline re-lock', () => {
    video.currentTime = 60;
    player.resyncAV();
    expect(video.currentTime).toBe(60 - CONFIG.PLAYER.RESYNC_SEEK_BACK);
  });

  it('resyncAV clamps the seek target at 0', () => {
    video.currentTime = 0.3;
    player.resyncAV();
    expect(video.currentTime).toBe(0);
  });

  it('resyncAV debounces while a resync is already in flight', () => {
    video.currentTime = 60;
    player.resyncAV();            // → 59.5, now resyncing
    expect(video.currentTime).toBe(60 - CONFIG.PLAYER.RESYNC_SEEK_BACK);
    video.currentTime = 100;      // pretend playback advanced
    player.resyncAV();            // no-op while resyncing
    expect(video.currentTime).toBe(100);
  });

  it('shows a Resyncing… message and clears it once playback resumes', () => {
    const osd = container.querySelector('#player-osd')!;
    player.resyncAV();
    expect(osd.textContent).toContain('Resyncing');
    video.dispatchEvent(new Event('playing'));
    expect(osd.textContent).not.toContain('Resyncing');
  });

  it('keeps a status message up when a guide refresh lands', () => {
    const osd = container.querySelector('#player-osd')!;
    player.resyncAV();
    player.refreshOsd();
    expect(osd.textContent).toContain('Resyncing');
  });

  it('redraws the OSD when the tracks change, so it follows a translation\'s progress', () => {
    const refresh = vi.spyOn(player, 'refreshOsd');
    (player as unknown as { tracks: { options: { onChanged: () => void } } }).tracks.options.onChanged();
    expect(refresh).toHaveBeenCalled();
  });

  it('a pointer click on the resync control seeks backward', () => {
    video.currentTime = 60;
    const btn = container.querySelector('[data-resync]') as HTMLElement;
    btn.getBoundingClientRect = () => ({ left: 900, right: 932, width: 32, top: 0, bottom: 32 }) as DOMRect;
    container.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 916, clientY: 16 }));
    expect(video.currentTime).toBe(60 - CONFIG.PLAYER.RESYNC_SEEK_BACK);
  });
});

describe('Player catch-up completion', () => {
  it('derives Xtream catch-up candidates only when playback needs them', () => {
    const internals = player as unknown as {
      xtreamCatchupSources: (channel: typeof DERIVED_XTREAM_CHANNEL) =>
        Array<{ kind: string; url: string }>;
    };

    const sources = internals.xtreamCatchupSources(DERIVED_XTREAM_CHANNEL);

    expect(sources.map(source => source.kind)).toEqual([
      'path-hls',
      'path-bare',
      'path-ts',
      'legacy-hls',
      'legacy-bare',
      'legacy-ts',
    ]);
    expect(sources[0].url)
      .toBe('http://host/timeshift/u1/p1/{duration}/{start}/42.m3u8');
  });

  it('resolves an Xtream timeshift URL in the provider timezone', async () => {
    playlistMock.getByIndex.mockReturnValue(DERIVED_XTREAM_CHANNEL);
    const start = Date.UTC(2026, 6, 21, 19, 30) / 1000;
    player.play(0, {
      ...CATCHUP,
      start,
      end: start + 3661,
    });
    await flush();
    expect(video.src)
      .toContain('/timeshift/u1/p1/62/2026-07-21:15-30/42.m3u8');
  });

  describe('unbounded catch-up URLs', () => {
    const SHIFT_CHANNEL = {
      ...CHANNEL, url: 'http://host/play/c1.ts', catchup: 'shift', catchupSource: '',
    };
    const loads = () => {
      const pipeline = (player as unknown as {
        pipeline: { load(url: string, extras: unknown, opts?: unknown): void };
      }).pipeline;
      return vi.spyOn(pipeline, 'load');
    };
    const keepElement = () => vi.spyOn(
      player as unknown as { recreateVideoEl(): void }, 'recreateVideoEl',
    ).mockImplementation(() => {});
    const utcOf = (url: string) => Number(/[?&]utc=(\d+)/.exec(url)?.[1]);

    beforeEach(() => {
      vi.setSystemTime(new Date((CATCHUP.start + 600) * 1000));
      video = fakeVideo(Infinity);
      player.init(video);
      playlistMock.getByIndex.mockReturnValue(SHIFT_CHANNEL);
    });

    it.each(['stop', 'retry'])('keeps the last good offset through failure and %s', async action => {
      player.enterLivePreview();
      player.play(0, { ...CATCHUP, resumeSecs: 30 });
      await flush();
      video.dispatchEvent(new Event('loadedmetadata'));
      video.currentTime = 40;
      video.load = () => { video.currentTime = 0; };
      player['failLive']('stall_exhausted');
      const snapshot = player.getLivePlaybackSnapshot();
      if (action === 'stop') player.stop();
      else {
        const load = loads();
        player.handleAction('play');
        expect(utcOf(load.mock.calls[0][0])).toBe(CATCHUP.start + 70);
      }
      expect(StorageService.setCatchupProgress).toHaveBeenLastCalledWith(
        expect.objectContaining({ position: 70 }), 7);
      expect(snapshot?.catchup?.position).toBe(70);
    });

    it('keeps a seek made before the first metadata through preview and suspension', async () => {
      keepElement();
      player.enterLivePreview();
      player.play(0, { ...CATCHUP, resumeSecs: 30 });
      await flush();
      player.exitLivePreview();
      expect(player.seekFromPhone(70)).toBe(true);
      player.enterLivePreview();
      expect(player.getLivePlaybackSnapshot()?.catchup?.position).toBe(70);
      player.suspend();
      player.resume();
      await flush();
      expect(utcOf(video.src)).toBe(CATCHUP.start + 70);
    });

    it('resumes by starting the URL at the resume position', async () => {
      player.play(0, { ...CATCHUP, resumeSecs: 30 });
      await flush();
      expect(utcOf(video.src)).toBe(CATCHUP.start + 30);
      video.dispatchEvent(new Event('loadedmetadata'));
      expect(video.currentTime).toBe(0);
    });

    it('seeks by rebuilding the URL and shows program-relative time', async () => {
      keepElement();
      player.play(0, CATCHUP);
      await flush();
      player.showOSD();
      expect(player.canSeek()).toBe(true);
      const load = loads();
      video.currentTime = 20;
      press('right', 1);
      commitSeek();
      const target = 20 + 10;
      expect(utcOf(load.mock.calls[0][0])).toBe(CATCHUP.start + target);
      video.currentTime = 5;
      video.dispatchEvent(new Event('timeupdate'));
      player.showOSD();
      expect(elapsed()).toBe('0:35');
    });

    it('returns to live when playback reaches the program end', async () => {
      keepElement();
      player.play(0, { ...CATCHUP, resumeSecs: 100 });
      await flush();
      const load = loads();
      video.currentTime = 19;
      video.dispatchEvent(new Event('timeupdate'));
      expect(load).not.toHaveBeenCalled();
      video.currentTime = 20;
      video.dispatchEvent(new Event('timeupdate'));
      expect(load.mock.calls[0][0]).toBe('http://host/play/c1.ts');
      expect(vi.mocked(StorageService.setCatchupProgress)).toHaveBeenCalledWith(
        expect.objectContaining({ completed: true, position: 120 }), 7,
      );
    });

    it('a stall reload continues from the program position', async () => {
      keepElement();
      player.play(0, { ...CATCHUP, resumeSecs: 40 });
      await flush();
      const load = loads();
      video.currentTime = 15;
      (player as unknown as { reloadCurrentStream(): void }).reloadCurrentStream();
      expect(utcOf(load.mock.calls[0][0])).toBe(CATCHUP.start + 55);
    });

    it('does not finish early when the stream from the offset is shorter than the program', async () => {
      video = fakeVideo(1200);
      player.init(video);
      const hour = { ...CATCHUP, end: CATCHUP.start + 3600, resumeSecs: 2400 };
      player.play(0, hour);
      await flush();
      vi.mocked(StorageService.setCatchupProgress).mockClear();
      video.currentTime = 30;
      player.handleAction('back');
      expect(StorageService.setCatchupProgress).toHaveBeenCalledWith(
        expect.objectContaining({ position: 2430, duration: 3600, completed: false }), 7);
    });

    it('stays paused when a seek reloads the stream', async () => {
      keepElement();
      player.play(0, CATCHUP);
      await flush();
      player.showOSD();
      player.handleAction('pause');
      expect(video.paused).toBe(true);
      press('right', 1);
      commitSeek();
      // The fresh stream autoplays, then reports it is playing.
      void video.play();
      video.dispatchEvent(new Event('playing'));
      expect(video.paused).toBe(true);
    });

    it('leaves a movie played before the reloaded stream plays unpaused', async () => {
      keepElement();
      player.play(0, CATCHUP);
      await flush();
      player.showOSD();
      player.handleAction('pause');
      press('right', 1);
      commitSeek();
      player.playVod({
        url: 'http://host/movie/u/p/10.ts', title: 'Movie One', poster: '', accountId: 'x1', itemId: '10',
        kind: 'vod', resumeSecs: 0, subtitles: [], onBack: vi.fn(),
      });
      await flush();
      void video.play();
      video.dispatchEvent(new Event('playing'));
      expect(video.paused).toBe(false);
    });
  });

  it('a stall reload resumes bounded catch-up where it was', async () => {
    vi.spyOn(player as unknown as { recreateVideoEl(): void }, 'recreateVideoEl')
      .mockImplementation(() => {});
    player.play(0, CATCHUP);
    await flush();
    video.currentTime = 50;
    (player as unknown as { reloadCurrentStream(): void }).reloadCurrentStream();
    video.currentTime = 0;
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(video.currentTime).toBe(50);
  });

  const freezeMs = CONFIG.PLAYER.STALL_POLL_MS * CONFIG.PLAYER.STALL_FREEZE_TICKS;

  async function startFrozenCatchup(resumeSecs = 0) {
    const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Web0S; Linux/SmartTV) Chrome/53.0');
    onTestFinished(() => ua.mockRestore());
    const swap = vi.spyOn(player as unknown as { recreateVideoEl(): void }, 'recreateVideoEl')
      .mockImplementation(() => {});
    player.play(0, { ...CATCHUP, resumeSecs });
    await flush();
    Object.defineProperties(video, {
      readyState: { value: 4, configurable: true },
      seeking: { value: true, configurable: true },
    });
    swap.mockClear();
    return swap;
  }

  it('respects a user pause before the first catch-up frame', async () => {
    const swap = await startFrozenCatchup();
    player['pauseToggle']();
    expect(video.paused).toBe(true);
    vi.advanceTimersByTime(3 * freezeMs);
    expect(swap).not.toHaveBeenCalled();
  });

  it('retries a catch-up resume that never landed', async () => {
    const swap = await startFrozenCatchup(45);
    video.dispatchEvent(new Event('loadedmetadata'));
    video.currentTime = 0;
    vi.advanceTimersByTime(3 * freezeMs);
    expect(swap).toHaveBeenCalledOnce();
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(video.currentTime).toBe(45);
  });

  it('lets a scrub across the freeze deadline commit before recovery', async () => {
    const swap = await startFrozenCatchup();
    video.dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(2 * freezeMs + CONFIG.PLAYER.STALL_POLL_MS - 1);
    player.showOSD();
    press('right', 2);
    commitSeek();
    expect(swap).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(20);
  });

  it('does not replenish the reconnect budget from seeks completed between polls', async () => {
    await startFrozenCatchup();
    video.dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(2 * freezeMs + CONFIG.PLAYER.STALL_POLL_MS);
    const watchdog = player['stallWatchdog'];
    expect(watchdog.currentReloadCount()).toBe(1);
    Object.defineProperty(video, 'seeking', { value: false });
    video.dispatchEvent(new Event('playing'));
    for (let i = 1; i <= 7; i++) {
      player['seekTo'](i * 10);
      video.dispatchEvent(new Event('seeked'));
      vi.advanceTimersByTime(CONFIG.PLAYER.STALL_POLL_MS);
    }
    expect(watchdog.currentReloadCount()).toBe(1);
  });

  it('steps from an unlanded catch-up resume rather than the empty element', async () => {
    await startFrozenCatchup(45);
    video.dispatchEvent(new Event('loadedmetadata'));
    video.currentTime = 0;
    expect(player.seekState()).toMatchObject({ position: 45 });
    press('right', 1);
    commitSeek();
    expect(video.currentTime).toBe(55);
  });

  it.each(['startup', 'media'])('uses the remaining catch-up budget after a reload %s error', async via => {
    vi.mocked(StorageService.getLiveReconnectAttempts).mockReturnValueOnce(2);
    const swap = await startFrozenCatchup();
    video.dispatchEvent(new Event('playing'));
    video.currentTime = 50;
    vi.advanceTimersByTime(2 * freezeMs + CONFIG.PLAYER.STALL_POLL_MS);
    expect(swap).toHaveBeenCalledOnce();
    video.currentTime = 0;
    const reject = () => {
      if (via === 'startup') {
        player['onStartupFailure']('unsupported', { readyState: 0, networkState: 3 }, 500);
      } else {
        Object.assign(video, { error: { code: 4 } });
        video.dispatchEvent(new Event('error'));
      }
    };
    reject();
    vi.advanceTimersByTime(2 * CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
    expect(swap).toHaveBeenCalledTimes(2);
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(video.currentTime).toBe(50);
    reject();
    vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
    expect(swap).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.osd-message')?.textContent).toBe(t('player.streamError'));
  });

  it('does not retry a catch-up rejected before its first frame', async () => {
    const swap = await startFrozenCatchup();
    player['onStartupFailure']('unsupported', { readyState: 0, networkState: 3 }, 500);
    expect(container.querySelector('.osd-message')?.textContent).toBe(t('player.streamError'));
    vi.advanceTimersByTime(freezeMs);
    expect(swap).not.toHaveBeenCalled();
  });

  it('bounds native retries when a catch-up seek keeps snapping back', async () => {
    const native = fakeAsyncSeekVideo(120);
    video = native.video;
    player.init(video);
    const swap = await startFrozenCatchup();
    Object.defineProperty(video, 'seeking', { value: false });
    video.dispatchEvent(new Event('playing'));
    native.settleSeek(70);
    player.seekFromPhone(40);
    for (let i = 0; i < 3; i++) {
      video.dispatchEvent(new Event('seeking'));
      vi.advanceTimersByTime(6000);
      native.settleSeek(70);
    }
    vi.advanceTimersByTime(2000);
    expect(swap).toHaveBeenCalledOnce();
    expect(native.requestedTimes).toEqual([40, 40]);
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(native.requestedTime()).toBe(40);
  });

  it('follows actual playback after both catch-up seeks miss the target', async () => {
    const native = fakeAsyncSeekVideo(120);
    video = native.video;
    player.init(video);
    await startFrozenCatchup();
    Object.defineProperty(video, 'seeking', { value: false });
    video.dispatchEvent(new Event('playing'));
    native.advanceTo(70);
    player.seekFromPhone(40);
    native.settleSeek(70);
    native.settleSeek(70);
    native.advanceTo(70.2);
    expect(player.seekState()).toMatchObject({ position: 40 });
    native.advanceTo(72);
    expect(player.seekState()).toMatchObject({ position: 72 });
    press('right', 1);
    commitSeek();
    expect(native.requestedTimes).toEqual([40, 40, 82]);
  });

  it('reloads a stuck webOS catch-up seek at the latest requested position', async () => {
    const swap = await startFrozenCatchup();
    video.dispatchEvent(new Event('playing'));
    video.currentTime = 70;
    vi.advanceTimersByTime(freezeMs * 2);
    player['seekTo'](40);
    video.dispatchEvent(new Event('timeupdate'));
    video.currentTime = 70; // The native element reported the target, then snapped back.
    vi.advanceTimersByTime(freezeMs);
    expect(swap).not.toHaveBeenCalled();
    vi.advanceTimersByTime(freezeMs);
    expect(swap).toHaveBeenCalledOnce();
    video.currentTime = 0;
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(video.currentTime).toBe(40);
    Object.defineProperty(video, 'seeking', { value: false });
    video.currentTime = 43;
    video.dispatchEvent(new Event('timeupdate'));
    expect(player.seekState()).toMatchObject({ position: 43 });
  });

  it('plays live with a notice when the catch-up URL cannot be built', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(showToast).mockClear();
    playlistMock.getByIndex.mockReturnValue({
      ...CHANNEL, catchupSource: 'http://host/catchup/{catchup-id}',
    });
    player.play(0, CATCHUP);
    await flush();
    expect(video.src).toBe('http://host/play/c1');
    expect(showToast).toHaveBeenCalledWith(t('epg.catchupUnavailable'));
    expect(player.getCurrentCatchupStart()).toBeNull();
    vi.mocked(StorageService.setCatchupProgress).mockClear();
    video.currentTime = 60;
    player.handleAction('back');
    expect(StorageService.setCatchupProgress).not.toHaveBeenCalled();
    expect(warn.mock.calls.map(args => args.join(' '))).toEqual(expect.arrayContaining([
      expect.stringContaining('event=catchup.url.unavailable type=default'),
    ]));
    warn.mockRestore();
  });

  it('plays a vod program from its catch-up id and saves the id with progress', async () => {
    playlistMock.getByIndex.mockReturnValue({ ...CHANNEL, catchup: 'vod', catchupSource: '' });
    player.play(0, { ...CATCHUP, catchupId: 'http://host/vod/p1.m3u8' });
    await flush();
    expect(video.src).toBe('http://host/vod/p1.m3u8');
    vi.mocked(StorageService.setCatchupProgress).mockClear();
    video.currentTime = 60;
    player.handleAction('back');
    expect(StorageService.setCatchupProgress).toHaveBeenCalledWith(
      expect.objectContaining({ catchupId: 'http://host/vod/p1.m3u8', position: 60 }), 7);
  });

  it('uses an explicit Xtream catch-up source as written', async () => {
    const start = Date.UTC(2026, 6, 21, 19, 30) / 1000;
    playlistMock.getByIndex.mockReturnValue({
      ...CHANNEL,
      url: 'http://host/live/u1/p1/42.ts',
      catchup: 'xtream',
      catchupSource: 'http://host/archive/{start}/{duration}?c={channel-id}',
      catchupTimeZone: 'UTC',
    });
    player.play(0, { ...CATCHUP, start, end: start + 3600 });
    await flush();
    expect(video.src).toBe('http://host/archive/2026-07-21:19-30/60?c=c1');
  });

  it('builds M3U catch-up URLs through the catch-up URL builder', async () => {
    vi.setSystemTime(new Date((CATCHUP.start + 600) * 1000));
    playlistMock.getByIndex.mockReturnValue({
      ...CHANNEL, url: 'http://host/play/c1.ts?token=t1', catchup: 'shift', catchupSource: '',
    });
    player.play(0, CATCHUP);
    await flush();
    expect(video.src).toBe(
      `http://host/play/c1.ts?token=t1&utc=${CATCHUP.start}&lutc=${CATCHUP.start + 600}`,
    );

    playlistMock.getByIndex.mockReturnValue({
      ...CHANNEL,
      catchupSource: 'http://host/catchup/c1/{utc}/{utc}?d={duration:60}',
      catchupCorrection: 1,
    });
    player.play(0, CATCHUP);
    await flush();
    expect(video.src)
      .toBe(`http://host/catchup/c1/${CATCHUP.start + 3600}/${CATCHUP.start + 3600}?d=2`);
  });

  it('reports an unknown catch-up type that falls back to the source template', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    playlistMock.getByIndex.mockReturnValue({ ...CHANNEL, catchup: 'custom' });
    player.play(0, CATCHUP);
    await flush();
    expect(video.src).toBe(`http://host/catchup/c1?start=${CATCHUP.start}&end=${CATCHUP.end}`);
    expect(info.mock.calls.map(args => args.join(' '))).toEqual(
      expect.arrayContaining([
        expect.stringContaining('event=catchup.type.unknown fallback=default'),
      ]),
    );
    info.mockRestore();
  });

  it('fills the current time in a live stream URL', async () => {
    vi.setSystemTime(new Date(CATCHUP.start * 1000));
    playlistMock.getByIndex.mockReturnValue({ ...CHANNEL, url: 'http://host/play/c1?now={lutc}' });
    player.play(0);
    await flush();
    expect(video.src).toBe(`http://host/play/c1?now=${CATCHUP.start}`);
  });

  it('tries each Xtream catch-up candidate once in order', async () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const realVideo = document.createElement('video');
    container.appendChild(realVideo);
    player.init(realVideo);
    playlistMock.getByIndex.mockReturnValue(XTREAM_CHANNEL);
    const start = Date.UTC(2026, 6, 21, 19, 30) / 1000;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    player.play(0, { ...CATCHUP, start, end: start + 3600 });
    await flush();
    const urls: string[] = [];
    let video = realVideo;
    for (let attempt = 0; attempt < 6; attempt++) {
      video = container.querySelector('video')!;
      urls.push(video.src);
      video.dispatchEvent(new Event('error'));
      await flush();
    }

    expect(urls[0]).toContain('/timeshift/u1/p1/60/2026-07-21:15-30/42.ts');
    expect(urls[1]).toMatch(/\/timeshift\/u1\/p1\/60\/2026-07-21:15-30\/42$/);
    expect(urls[3]).toContain(
      '/streaming/timeshift.php?username=u1&password=p1&stream=42' +
      '&start=2026-07-21:15-30&duration=60&extension=ts',
    );
    expect(container.querySelector('video')).toBe(video);
    expect(warn.mock.calls.map(args => args.join(' '))).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          'event=xtream.catchup.variant.attempted variant=path-bare attempt=2 total=6',
        ),
        expect.stringContaining(
          'event=xtream.catchup.variant.attempted variant=legacy-ts attempt=4 total=6',
        ),
        expect.stringContaining(
          'event=xtream.catchup.variant.failed variant=legacy-hls attempt=6 total=6',
        ),
      ]),
    );
    warn.mockRestore();
  });

  it('does not switch catch-up variants after playback starts', async () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const realVideo = document.createElement('video');
    container.appendChild(realVideo);
    player.init(realVideo);
    playlistMock.getByIndex.mockReturnValue(XTREAM_CHANNEL);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    player.play(0, CATCHUP);
    await flush();
    realVideo.dispatchEvent(new Event('playing'));
    realVideo.dispatchEvent(new Event('error'));

    expect(container.querySelector('video')).toBe(realVideo);
    expect(warn.mock.calls.map(args => args.join(' ')).join('\n'))
      .not.toContain('event=xtream.catchup.variant.attempted');
  });

  it('stays on a failed catch-up and resumes it on OK', async () => {
    playlistMock.channels = [{}, {}];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onBack = vi.fn();
    player = new Player(container, onBack);
    player.init(video);
    player.play(0, CATCHUP);
    await flush();
    video.currentTime = 60;
    playlistMock.getByIndex.mockClear();
    vi.mocked(showToast).mockClear();

    video.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(2000);

    const osd = container.querySelector('#player-osd')!;
    expect(playlistMock.getByIndex).not.toHaveBeenCalledWith(1);
    expect(onBack).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
    expect(osd.querySelector('.osd-channel-name')?.textContent).toBe(CHANNEL.name);
    expect(osd.querySelector('.osd-message')?.textContent).toBe(t('player.streamError'));

    player.handleAction('select');
    await flush();
    expect(player.getCurrentCatchupStart()).toBe(CATCHUP.start * 1000);
    expect(video.src).toContain('/catchup/');
    expect((player as unknown as { pendingResumeSecs: number }).pendingResumeSecs).toBe(60);
  });

  it('stays on a catch-up whose stall exhausts its reconnects', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    Object.assign(video, { readyState: 0, networkState: 2 });
    const onBack = vi.fn();
    player = new Player(container, onBack);
    player.init(video);
    const internals = player as unknown as { stallWatchdog: { start(monitor: boolean, max: number): void } };
    player.play(0, CATCHUP);
    await flush();
    playlistMock.getByIndex.mockClear();

    internals.stallWatchdog.start(true, 0);
    vi.advanceTimersByTime(CONFIG.PLAYER.STALL_POLL_MS * (CONFIG.PLAYER.STALL_FREEZE_TICKS + 1));

    expect(playlistMock.getByIndex).not.toHaveBeenCalledWith(1);
    expect(onBack).not.toHaveBeenCalled();
    expect(container.querySelector('#player-osd .osd-message')?.textContent).toBe(t('player.streamError'));
  });

  it('logs a catch-up stall\'s recovery as the stream\'s, not a live stream\'s', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    Object.assign(video, { readyState: 0, networkState: 2 });
    player = new Player(container, vi.fn());
    player.init(video);
    const internals = player as unknown as { stallWatchdog: { start(monitor: boolean, max: number): void } };
    player.play(0, CATCHUP);
    await flush();
    internals.stallWatchdog.start(true, 0);
    vi.advanceTimersByTime(CONFIG.PLAYER.STALL_POLL_MS * (CONFIG.PLAYER.STALL_FREEZE_TICKS + 1));
    const logged = error.mock.calls.map(call => call.join(' ')).filter(line => line.includes('event=playback.recovery.exhausted'));
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toMatch(/live/i);
  });

  it('resumes the channel live stream when the catch-up programme ends', async () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const v = document.createElement('video');
    Object.defineProperty(v, 'duration', { value: 120, configurable: true });
    container.appendChild(v);
    const onPlaybackChanged = vi.fn();
    player = new Player(container, vi.fn(), onPlaybackChanged);
    player.init(v);

    player.play(0, CATCHUP);
    await flush();
    expect(container.querySelector('video')!.src).toContain('/catchup/');
    expect(player.canSeek()).toBe(true);

    container.querySelector('video')!.dispatchEvent(new Event('ended'));
    await flush();

    expect(container.querySelector('video')!.src).toContain('/play/'); // live URL on the fresh element
    expect(player.canSeek()).toBe(false); // live, not seekable
    expect(onPlaybackChanged).toHaveBeenLastCalledWith(0, null);
  });
});

describe('Player playlist movie files', () => {
  const MOVIE = {
    ...CHANNEL_NO_CATCHUP, catchup: '', catchupSource: '', url: 'http://host/movies/m1.mkv?token=t1',
  };

  beforeEach(() => {
    playlistMock.getByIndex.mockReturnValue(MOVIE);
    vi.mocked(StorageService.getChannelResume).mockReturnValue(null);
    vi.mocked(StorageService.setChannelResume).mockClear();
    video = fakeVideo(1800);
    player.init(video);
  });

  it('ends rather than reconnects when the TV never reports its length', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const internals = player as unknown as { errorRetryPending: boolean; movieEnded: boolean };
    video = fakeVideo(Infinity);
    player.init(video);
    player.play(0);
    video.dispatchEvent(new Event('ended'));
    expect(internals.movieEnded).toBe(true);
    expect(internals.errorRetryPending).toBe(false);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('event=playback.live.ended');

    const restart = vi.spyOn(player as unknown as { restartMovieFile(at: number): void }, 'restartMovieFile')
      .mockImplementation(() => {});
    player.handleAction('select');
    expect(restart).toHaveBeenCalledWith(0);
  });

  it.each([
    ['ends where hls.js or Shaka ended it', 'isMseActive', true],
    ['reconnects where mpegts.js lost a live stream', 'isMpegtsActive', false],
  ] as const)('%s behind a movie-file URL', (_label, engine, ends) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const internals = player as unknown as {
      errorRetryPending: boolean; movieEnded: boolean;
      pipeline: { isMseActive(): boolean; isMpegtsActive(): boolean };
    };
    vi.spyOn(internals.pipeline, engine).mockReturnValue(true);
    video = fakeVideo(Infinity);
    player.init(video);
    player.play(0);
    video.dispatchEvent(new Event('ended'));
    expect(internals.movieEnded).toBe(ends);
    expect(internals.errorRetryPending).toBe(!ends);
  });

  it('seeks and pauses like VOD', () => {
    player.play(0);
    expect(player.canSeek()).toBe(true);
    expect(container.querySelector('[data-seekbar]')).not.toBeNull();
    expect(container.querySelector('.osd-time-end')!.textContent).toBe('30:00');

    press('right', 3);
    commitSeek();
    expect(video.currentTime).toBe(30);
    expect(elapsed()).toBe('0:30');

    player.handleAction('select');
    expect(video.paused).toBe(true);
  });

  it('steps with Fast-forward on a paused file rather than jump to its end', () => {
    Object.assign(video, { seekable: { length: 1, start: () => 0, end: () => 1800 } });
    player.play(0);
    player.handleAction('select');
    expect(video.paused).toBe(true);
    video.currentTime = 600;
    player.handleAction('fast_forward');
    commitSeek();
    expect(video.currentTime).toBe(610);
  });

  it('seeks from the phone with the OSD down, inside what plays', () => {
    player.play(0);
    player.hideOSD();
    expect(player.canSeek()).toBe(false);
    const state = player.seekState() as { end: number };
    expect(state).toMatchObject({ position: 0, start: 0, live: false });
    expect(state.end).toBeGreaterThan(1700);
    expect(player.seekFromPhone(600)).toBe(true);
    expect(video.currentTime).toBe(600);
    // The seek shows on the TV.
    expect(container.querySelector('#player-osd')!.classList.contains('hidden')).toBe(false);
    player.stop();
    expect(player.seekState()).toBeNull();
    expect(player.seekFromPhone(10)).toBe(false);
  });

  it('tells the phone a file still loading from one it can never seek', () => {
    let duration = NaN;
    Object.defineProperty(video, 'duration', { get: () => duration, configurable: true });
    player.play(0);
    expect(player.seekState()).toBe('loading');
    duration = Infinity;
    expect(player.seekState()).toBeNull();
  });

  describe('.ts channels', () => {
    const TS_MOVIE = { ...MOVIE, url: 'http://host/movie/u1/p1/m1.ts' };
    // What the TV reports for a .ts it loaded: a live one gives Infinity, or 0
    // with nothing seekable on webOS 4.
    const tsVideo = (duration: number, seekableEnd = duration, readyState = 4) => {
      const v = fakeVideo(duration);
      Object.assign(v, {
        readyState,
        seekable: seekableEnd > 0
          ? { length: 1, start: () => 0, end: () => seekableEnd } : { length: 0 },
      });
      return v;
    };
    const playTs = (v: HTMLVideoElement, url = TS_MOVIE.url) => {
      playlistMock.getByIndex.mockReturnValue({ ...TS_MOVIE, url });
      video = v;
      player.init(video);
      player.play(0);
    };
    const loaded = () => {
      video.src = 'http://host/attached';
      video.dispatchEvent(new Event('loadstart'));
      video.dispatchEvent(new Event('durationchange'));
      video.dispatchEvent(new Event('loadedmetadata'));
    };
    const report = (duration: number, seekableEnd: number) => Object.assign(video, {
      duration,
      seekable: seekableEnd > 0 ? { length: 1, start: () => 0, end: () => seekableEnd } : { length: 0 },
    });
    const reload = () => (player as unknown as { reloadCurrentStream(): void }).reloadCurrentStream();
    const keepElement = () => vi.spyOn(
      player as unknown as { recreateVideoEl(): void }, 'recreateVideoEl',
    ).mockImplementation(() => {});
    const liveSession = () => (player as unknown as { liveSession: number }).liveSession;
    const tsEvents = (info: { mock: { calls: unknown[][] } }) => info.mock.calls
      .map(args => args.join(' ')).filter(text => text.includes('event=playback.movie_file.ts'));

    it('seeks once the TV reports a movie length it can seek', () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      playTs(tsVideo(1800));
      expect(player.canSeek()).toBe(false);
      loaded();
      expect(player.canSeek()).toBe(true);
      expect(player.playingSummary()!.session).toBeUndefined();
      expect(tsEvents(info)).toEqual([expect.stringContaining('outcome=file duration=1800')]);
    });

    it.each([
      ['Infinity', Infinity, Infinity],
      ['0, as webOS 4 does', 0, 0],
      ['a length it cannot seek through', 1800, 0],
    ])('stays live when the TV reports %s', (_label, duration, seekableEnd) => {
      playTs(tsVideo(duration, seekableEnd), 'http://host/live/c1.ts');
      loaded();
      expect(player.canSeek()).toBe(false);
      expect(player.playingSummary()!.session).toBeDefined();
    });

    it('stays live and logs nothing when it plays through an MSE library', () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      const pipeline = (player as unknown as { pipeline: { isMseActive(): boolean } }).pipeline;
      vi.spyOn(pipeline, 'isMseActive').mockReturnValue(true);
      playTs(tsVideo(1800));
      loaded();
      expect(player.canSeek()).toBe(false);
      expect(tsEvents(info)).toEqual([]);
    });

    it('waits for loadedmetadata to resume a length that came before the metadata', () => {
      vi.mocked(StorageService.getChannelResume).mockReturnValue({
        channelKey: channelKey(TS_MOVIE), position: 600, duration: 1800, updatedAt: 1,
      });
      playTs(tsVideo(1800, 1800, 0));
      video.src = 'http://host/attached';
      video.dispatchEvent(new Event('loadstart'));
      video.dispatchEvent(new Event('durationchange'));
      expect(video.currentTime).toBe(0);
      Object.assign(video, { readyState: 1 });
      video.dispatchEvent(new Event('loadedmetadata'));
      expect(player.canSeek()).toBe(true);
      expect(video.currentTime).toBe(600);
    });

    it('turns into a movie file at loadedmetadata without a durationchange', () => {
      vi.mocked(StorageService.getChannelResume).mockReturnValue({
        channelKey: channelKey(TS_MOVIE), position: 600, duration: 1800, updatedAt: 1,
      });
      playTs(tsVideo(1800));
      video.src = 'http://host/attached';
      video.dispatchEvent(new Event('loadstart'));
      video.dispatchEvent(new Event('loadedmetadata'));
      expect(player.canSeek()).toBe(true);
      expect(container.querySelector('[data-seekbar]')).not.toBeNull();
      expect(video.currentTime).toBe(600);
    });

    it('logs once why a length that settles after the metadata stays live', () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      playTs(tsVideo(0));
      loaded();
      video.dispatchEvent(new Event('playing'));
      report(1800, 0);
      video.dispatchEvent(new Event('durationchange'));
      video.dispatchEvent(new Event('durationchange'));
      expect(tsEvents(info)).toEqual([expect.stringContaining('outcome=live reason=unseekable')]);
    });

    it('drops the live pause when a stream becomes a movie and later turns live again', () => {
      playTs(tsVideo(0));
      loaded();
      const start = vi.spyOn(globalThis, 'setInterval');
      const clear = vi.spyOn(globalThis, 'clearInterval');
      try {
        player.handleAction('pause');
        expect(video.paused).toBe(true);
        expect(container.querySelector('[data-golive]')?.textContent).toBe(t('player.goLive'));
        expect(start).toHaveBeenCalledOnce();
        const tick = start.mock.results[0].value;
        clear.mockClear();
        report(1800, 1800);
        video.dispatchEvent(new Event('durationchange'));
        expect(player.canSeek()).toBe(true);
        expect(clear).toHaveBeenCalledWith(tick);
      } finally {
        start.mockRestore();
        clear.mockRestore();
      }
      report(Infinity, 0);
      video.dispatchEvent(new Event('durationchange'));
      expect(player.canSeek()).toBe(false);
      expect(container.querySelector('[data-golive]')).toBeNull();
    });

    it('resumes once where the file was left', () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.mocked(StorageService.getChannelResume).mockReturnValue({
        channelKey: channelKey(TS_MOVIE), position: 600, duration: 1800, updatedAt: 1,
      });
      playTs(tsVideo(1800));
      loaded();
      expect(video.currentTime).toBe(600);
      expect(info.mock.calls.filter(args => args.join(' ').includes('resume seek'))).toHaveLength(1);
    });

    it('turns into a movie file when its length settles after the metadata', () => {
      vi.mocked(StorageService.getChannelResume).mockReturnValue({
        channelKey: channelKey(TS_MOVIE), position: 600, duration: 1800, updatedAt: 1,
      });
      playTs(tsVideo(0));
      loaded();
      expect(player.canSeek()).toBe(false);
      Object.assign(video, { duration: 1800, seekable: { length: 1, start: () => 0, end: () => 1800 } });
      video.dispatchEvent(new Event('durationchange'));
      expect(player.canSeek()).toBe(true);
      expect(container.querySelector('[data-seekbar]')).not.toBeNull();
      expect(video.currentTime).toBe(600);
    });

    it('turns live again when a reload reports a live length', () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      keepElement();
      playTs(tsVideo(1800));
      const session = player.playingSummary()!.session!;
      loaded();
      expect(player.canSeek()).toBe(true);
      reload();
      report(Infinity, Infinity);
      loaded();
      expect(player.canSeek()).toBe(false);
      expect(player.playingSummary()!.session).toBeGreaterThan(session);
      expect(tsEvents(info)).toEqual([
        expect.stringContaining('outcome=file'), expect.stringContaining('outcome=live reason=reload')]);
    });

    it('stays a movie file across a reload that reports the file again', () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      keepElement();
      playTs(tsVideo(1800));
      loaded();
      const session = liveSession();
      video.currentTime = 300;
      reload();
      video.currentTime = 0;
      loaded();
      expect(player.canSeek()).toBe(true);
      expect(video.currentTime).toBe(300);
      expect(liveSession()).toBe(session);
      expect(tsEvents(info)).toHaveLength(1);
    });

    it('keeps a movie file through a Luna reload that reports Infinity before its length', () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      keepElement();
      const pipeline = (player as unknown as { pipeline: { isLunaActive(): boolean } }).pipeline;
      vi.spyOn(pipeline, 'isLunaActive').mockReturnValue(true);
      playTs(tsVideo(1800));
      loaded();
      const session = liveSession();
      reload();
      report(Infinity, 0);
      loaded();
      report(1800, 1800);
      video.dispatchEvent(new Event('durationchange'));
      expect(player.canSeek()).toBe(true);
      expect(liveSession()).toBe(session);
      expect(tsEvents(info)).toHaveLength(1);
    });

    it('turns live again when a reload reports a length no movie has', () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      keepElement();
      playTs(tsVideo(1800));
      loaded();
      video.currentTime = 300;
      reload();
      report(0.08, 0.08);
      loaded();
      expect(player.canSeek()).toBe(false);
      expect((player as unknown as { pendingResumeSecs: number }).pendingResumeSecs).toBe(0);
      expect(tsEvents(info).at(-1)).toContain('outcome=live reason=reload');
    });

    it('stays live when a live .ts that played reports a length as its server ends it', () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      playTs(tsVideo(Infinity), 'http://host/live/c1.ts');
      loaded();
      video.dispatchEvent(new Event('playing'));
      video.currentTime = 76;
      report(79.5, 79.5);
      video.dispatchEvent(new Event('durationchange'));
      expect(player.canSeek()).toBe(false);
      expect(tsEvents(info)).toEqual([]);
      const reconnect = vi.spyOn(player as unknown as { onLiveEnded(): void }, 'onLiveEnded')
        .mockImplementation(() => {});
      video.dispatchEvent(new Event('ended'));
      expect(reconnect).toHaveBeenCalledOnce();
    });

    it('turns into a movie file when its length settles after it started to play', () => {
      playTs(tsVideo(0));
      loaded();
      video.dispatchEvent(new Event('playing'));
      video.currentTime = 5;
      report(1800, 1800);
      video.dispatchEvent(new Event('durationchange'));
      expect(player.canSeek()).toBe(true);
    });

    it('takes no length from the last stream before its own load starts', () => {
      playTs(tsVideo(1800));
      video.dispatchEvent(new Event('durationchange'));
      expect(player.canSeek()).toBe(false);
    });

    it.each([
      ['unseekable', 1800, 0],
      ['too_long', 2 ** 32, 2 ** 32],
    ])('logs once why a .ts with a length stays live: %s', (reason, duration, seekableEnd) => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      keepElement();
      playTs(tsVideo(duration, seekableEnd));
      loaded();
      expect(tsEvents(info)).toEqual([]);
      video.dispatchEvent(new Event('playing'));
      reload();
      loaded();
      video.dispatchEvent(new Event('playing'));
      expect(tsEvents(info)).toEqual([expect.stringContaining(`outcome=live reason=${reason}`)]);
    });

    it('logs nothing for a live length', () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      playTs(tsVideo(Infinity), 'http://host/live/c1.ts');
      loaded();
      expect(tsEvents(info)).toEqual([]);
    });

    it('tells the phone a live .ts that already played cannot seek while it reconnects', () => {
      keepElement();
      playTs(tsVideo(Infinity), 'http://host/live/c1.ts');
      loaded();
      video.dispatchEvent(new Event('loadeddata'));
      reload();
      Object.assign(video, { duration: NaN, readyState: 0 });
      expect(player.seekState()).toBeNull();
    });

    it('stays live for a length too short to be a movie, so its early end can try PLEX', () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      playTs(tsVideo(0.08));
      loaded();
      video.dispatchEvent(new Event('playing'));
      expect(player.canSeek()).toBe(false);
      expect(tsEvents(info)).toEqual([expect.stringContaining('outcome=live reason=too_short')]);
    });

    describe('over a connection the length read took', () => {
      type Internals = {
        pipeline: { noteTsFailure(): boolean; retryTsOnPlex(): boolean; escalate(): boolean };
        reloadCurrentStream(): void;
        onEnded(): void;
        onStartupFailure(failure: 'unsupported', probe: { readyState: number; networkState: number }, ms: number): void;
      };
      const internals = () => player as unknown as Internals;

      it('reloads over PLEX when it ends soon after it started', () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const note = vi.spyOn(internals().pipeline, 'noteTsFailure').mockReturnValue(true);
        const reload = vi.spyOn(internals(), 'reloadCurrentStream').mockImplementation(() => {});
        const ended = vi.spyOn(internals(), 'onEnded').mockImplementation(() => {});
        playTs(tsVideo(1800));
        loaded();
        expect(player.canSeek()).toBe(true);
        video.currentTime = 3;
        video.dispatchEvent(new Event('ended'));
        expect(note).toHaveBeenCalledOnce();
        expect(reload).toHaveBeenCalledOnce();
        expect(ended).not.toHaveBeenCalled();
      });

      it('ends normally once it played to its end', () => {
        const note = vi.spyOn(internals().pipeline, 'noteTsFailure').mockReturnValue(true);
        const ended = vi.spyOn(internals(), 'onEnded').mockImplementation(() => {});
        playTs(tsVideo(1800));
        loaded();
        video.currentTime = 1799.5;
        video.dispatchEvent(new Event('ended'));
        expect(note).not.toHaveBeenCalled();
        expect(ended).toHaveBeenCalledOnce();
      });

      it('replays over PLEX when it never started', () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const retry = vi.spyOn(internals().pipeline, 'retryTsOnPlex').mockReturnValue(true);
        vi.spyOn(internals().pipeline, 'escalate').mockReturnValue(false);
        playTs(tsVideo(1800));
        loaded();
        expect(player.canSeek()).toBe(true);
        internals().onStartupFailure('unsupported', { readyState: 1, networkState: 2 }, 500);
        expect(retry).toHaveBeenCalledOnce();
      });
    });

    describe('on a server that cannot seek', () => {
      const seeked = (at: number) => {
        video.currentTime = at;
        video.dispatchEvent(new Event('seeked'));
      };
      const seekTo = (time: number) => (player as unknown as { seekTo(time: number): number | null }).seekTo(time);
      const resumeAt = (position: number) => vi.mocked(StorageService.getChannelResume).mockReturnValue({
        channelKey: channelKey(TS_MOVIE), position, duration: 1800, updatedAt: 1,
      });

      it('turns live and drops its resume point when the resume seek misses twice', () => {
        const info = vi.spyOn(console, 'log').mockImplementation(() => {});
        resumeAt(600);
        playTs(tsVideo(1800));
        loaded();
        expect(video.currentTime).toBe(600);
        seeked(4);
        expect(video.currentTime).toBe(600);
        expect(player.canSeek()).toBe(true);
        seeked(5);
        expect(player.canSeek()).toBe(false);
        expect(player.playingSummary()!.session).toBeDefined();
        expect(StorageService.setChannelResume).toHaveBeenLastCalledWith(
          expect.objectContaining({ channelKey: channelKey(TS_MOVIE), position: 0 }));
        expect(tsEvents(info)).toEqual([
          expect.stringContaining('outcome=file'), expect.stringContaining('outcome=live reason=seek_failed')]);
        report(1800, 1800);
        video.dispatchEvent(new Event('durationchange'));
        expect(player.canSeek()).toBe(false);
      });

      it('turns live when a seek that landed snaps back to where it played', () => {
        const info = vi.spyOn(console, 'log').mockImplementation(() => {});
        resumeAt(600);
        playTs(tsVideo(1800));
        loaded();
        seeked(600);
        expect(player.canSeek()).toBe(true);
        video.currentTime = 1;
        video.dispatchEvent(new Event('timeupdate'));
        expect(player.canSeek()).toBe(false);
        expect(StorageService.setChannelResume).toHaveBeenLastCalledWith(
          expect.objectContaining({ channelKey: channelKey(TS_MOVIE), position: 0 }));
        expect(tsEvents(info).at(-1)).toContain('outcome=live reason=seek_failed');
        expect(showToast).toHaveBeenLastCalledWith(t('player.cannotSeek'));
      });

      it('keeps a seek that plays on from where it landed, or a jump after the check', () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
        resumeAt(600);
        playTs(tsVideo(1800));
        loaded();
        seeked(600);
        video.dispatchEvent(new Event('playing'));
        now.mockReturnValue(1_001_000);
        video.currentTime = 601;
        video.dispatchEvent(new Event('timeupdate'));
        now.mockReturnValue(1_000_000 + CONFIG.PLAYER.TS_SEEK_CHECK_SECS * 1000 + 1);
        video.currentTime = 1;
        video.dispatchEvent(new Event('timeupdate'));
        expect(player.canSeek()).toBe(true);
      });

      it('ends like a movie once it turned live for a seek that snapped back', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'log').mockImplementation(() => {});
        resumeAt(600);
        playTs(tsVideo(1800));
        loaded();
        seeked(600);
        video.currentTime = 1;
        video.dispatchEvent(new Event('timeupdate'));
        expect(player.canSeek()).toBe(false);
        video.currentTime = 1800;
        video.dispatchEvent(new Event('ended'));
        expect((player as unknown as { movieEnded: boolean }).movieEnded).toBe(true);
        expect(warn.mock.calls.flat().join(' ')).not.toContain('event=playback.live.ended');
      });

      it('keeps a file that misses while the user moves on to a new target', () => {
        resumeAt(600);
        playTs(tsVideo(1800));
        loaded();
        seeked(4);
        player.handleAction('right');
        (player as unknown as { commitScrub(): boolean }).commitScrub();
        seeked(5);
        expect(player.canSeek()).toBe(true);
      });

      it('checks a new load on its own, not against the last load\'s seek', () => {
        keepElement();
        playTs(tsVideo(1800));
        loaded();
        seeked(1790);
        reload();
        loaded();
        video.currentTime = 0;
        video.dispatchEvent(new Event('timeupdate'));
        expect(player.canSeek()).toBe(true);
      });

      it('turns live when a seek made while paused snaps back once it plays', () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
        playTs(tsVideo(1800));
        loaded();
        video.dispatchEvent(new Event('playing'));
        player.handleAction('select');
        expect(video.paused).toBe(true);
        seekTo(600);
        seeked(600);
        now.mockReturnValue(1_000_000 + CONFIG.PLAYER.TS_SEEK_CHECK_SECS * 1000 + 1);
        void video.play();
        video.dispatchEvent(new Event('playing'));
        video.currentTime = 1;
        video.dispatchEvent(new Event('timeupdate'));
        expect(player.canSeek()).toBe(false);
      });

      it('stays live on its next play once it could not seek', () => {
        resumeAt(600);
        playTs(tsVideo(1800));
        loaded();
        seeked(600);
        video.currentTime = 1;
        video.dispatchEvent(new Event('timeupdate'));
        expect(player.canSeek()).toBe(false);
        playTs(tsVideo(1800));
        loaded();
        expect(player.canSeek()).toBe(false);
      });

      it('holds the stall watchdog while it sits frozen at its end', () => {
        resumeAt(600);
        playTs(tsVideo(1800));
        loaded();
        seeked(600);
        video.currentTime = 1;
        video.dispatchEvent(new Event('timeupdate'));
        expect(player.canSeek()).toBe(false);
        const watchdog = (player as unknown as {
          stallWatchdog: { holdStall(recovery: unknown): boolean };
        }).stallWatchdog;
        const recovery = { probe: {}, frozenMs: 10000, cause: 'stall', reloadCount: 0, maxReloads: 3 };
        expect(watchdog.holdStall(recovery)).toBe(false);
        video.currentTime = 1799.5;
        expect(watchdog.holdStall(recovery)).toBe(true);
      });

      it('keeps a file paused soon after a seek that landed', () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
        playTs(tsVideo(1800));
        loaded();
        video.dispatchEvent(new Event('playing'));
        video.currentTime = 100;
        seekTo(600);
        seeked(600);
        now.mockReturnValue(1_002_500);
        player.handleAction('select');
        video.currentTime = 602.5;
        video.dispatchEvent(new Event('timeupdate'));
        expect(player.canSeek()).toBe(true);
      });

      it('checks a resume seek once the slow start plays, not from the seek', () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
        resumeAt(600);
        playTs(tsVideo(1800));
        loaded();
        seeked(600);
        now.mockReturnValue(1_000_000 + CONFIG.PLAYER.TS_SEEK_CHECK_SECS * 1000 + 2000);
        video.dispatchEvent(new Event('playing'));
        video.currentTime = 1;
        video.dispatchEvent(new Event('timeupdate'));
        expect(player.canSeek()).toBe(false);
      });

      it('still ends like a movie when it plays again after it could not seek', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        resumeAt(600);
        playTs(tsVideo(1800));
        loaded();
        seeked(600);
        video.currentTime = 1;
        video.dispatchEvent(new Event('timeupdate'));
        playTs(tsVideo(1800));
        loaded();
        video.currentTime = 1800;
        video.dispatchEvent(new Event('ended'));
        expect((player as unknown as { movieEnded: boolean }).movieEnded).toBe(true);
      });

      it('lets OK play on once it turned live while paused', () => {
        playTs(tsVideo(1800));
        loaded();
        video.dispatchEvent(new Event('playing'));
        player.handleAction('select');
        expect(video.paused).toBe(true);
        seekTo(600);
        seeked(4);
        seeked(5);
        expect(player.canSeek()).toBe(false);
        player.handleAction('select');
        expect(video.paused).toBe(false);
      });

      it('turns live when two seeks made while paused snap back to where it stood', () => {
        playTs(tsVideo(1800));
        loaded();
        video.dispatchEvent(new Event('playing'));
        video.currentTime = 100;
        player.handleAction('select');
        seekTo(130);
        seeked(130);
        seekTo(160);
        video.dispatchEvent(new Event('seeking'));
        seeked(160);
        void video.play();
        video.dispatchEvent(new Event('playing'));
        video.currentTime = 100.5;
        video.dispatchEvent(new Event('timeupdate'));
        expect(player.canSeek()).toBe(false);
      });

      it('shows no live lag for a pause after it turned live', () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
        const internals = player as unknown as { liveDvr: { lag(): number } };
        playTs(tsVideo(1800));
        loaded();
        video.dispatchEvent(new Event('playing'));
        seekTo(600);
        seeked(4);
        seeked(5);
        expect(player.canSeek()).toBe(false);
        player.handleAction('pause');
        expect(video.paused).toBe(true);
        now.mockReturnValue(1_030_000);
        player.handleAction('select');
        expect(video.paused).toBe(false);
        expect(internals.liveDvr.lag()).toBe(0);
      });

      it('stays a movie file when a missed seek lands on its retry', () => {
        resumeAt(600);
        playTs(tsVideo(1800));
        loaded();
        seeked(4);
        seeked(600);
        seeked(4);
        expect(player.canSeek()).toBe(true);
      });

      it('turns live after two Luna seeks that never land', () => {
        const pipeline = (player as unknown as { pipeline: { lunaSeekFailures(): number } }).pipeline;
        const failures = vi.spyOn(pipeline, 'lunaSeekFailures').mockReturnValue(1);
        resumeAt(600);
        playTs(tsVideo(1800));
        loaded();
        seeked(600);
        expect(player.canSeek()).toBe(true);
        failures.mockReturnValue(2);
        seeked(600);
        expect(player.canSeek()).toBe(false);
      });
    });

    it('turns live again when a Luna reload reports Infinity from its source info', () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      keepElement();
      const pipeline = (player as unknown as {
        pipeline: { isLunaActive(): boolean; lunaHasSourceInfo(): boolean };
      }).pipeline;
      vi.spyOn(pipeline, 'isLunaActive').mockReturnValue(true);
      const sourceInfo = vi.spyOn(pipeline, 'lunaHasSourceInfo').mockReturnValue(false);
      playTs(tsVideo(1800));
      loaded();
      const session = liveSession();
      reload();
      report(Infinity, 0);
      sourceInfo.mockReturnValue(true);
      loaded();
      expect(player.canSeek()).toBe(false);
      expect(liveSession()).toBeGreaterThan(session);
      expect(tsEvents(info)).toEqual([
        expect.stringContaining('outcome=file'), expect.stringContaining('outcome=live reason=reload')]);
    });

    it('tells the phone a .ts is live, not loading, until the TV reports a movie length', () => {
      playTs(tsVideo(NaN, 0, 0));
      expect(player.seekState()).toBeNull();
      Object.assign(video, { duration: Infinity, readyState: 4 });
      loaded();
      expect(player.seekState()).toBeNull();
    });
  });

  it.each([
    ['an extensionless URL', 'http://host/play/c1', 1800],
    ['a placeholder length', 'http://host/movies/m1.mp4', 2 ** 32],
  ])('stays live for %s', (_label, url, duration) => {
    playlistMock.getByIndex.mockReturnValue({ ...MOVIE, url });
    video = fakeVideo(duration);
    player.init(video);
    player.play(0);
    expect(player.canSeek()).toBe(false);
    expect(container.querySelector('[data-seekbar]')).toBeNull();
  });

  it('stays live when the file URL plays through an MSE library', () => {
    const pipeline = (player as unknown as { pipeline: { isMseActive(): boolean } }).pipeline;
    vi.spyOn(pipeline, 'isMseActive').mockReturnValue(true);
    player.play(0);
    expect(player.canSeek()).toBe(false);
    expect(container.querySelector('[data-seekbar]')).toBeNull();
  });

  it('drops the point at the end and keeps the OSD up to play it again', () => {
    player.play(0);
    player.hideOSD();
    video.currentTime = 1800;
    video.pause();
    video.dispatchEvent(new Event('ended'));
    expect(StorageService.setChannelResume).toHaveBeenLastCalledWith(
      expect.objectContaining({ position: 1800, duration: 1800 }));
    expect(container.querySelector('#player-osd')!.classList.contains('hidden')).toBe(false);
    expect(player.canSeek()).toBe(true);
  });

  it('keeps the resume point when the file fails', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(StorageService.getLiveReconnectAttempts).mockReturnValueOnce(0);
    player.play(0);
    let duration = 1800;
    Object.defineProperty(video, 'duration', { get: () => duration, configurable: true });
    (video as unknown as { load(): void }).load = () => { duration = NaN; video.currentTime = 0; };
    video.currentTime = 1200;
    vi.mocked(StorageService.setChannelResume).mockClear();

    video.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(2000);
    player.handleAction('back');

    expect(StorageService.setChannelResume).toHaveBeenCalledWith(expect.objectContaining({ position: 1200 }));
    expect(StorageService.setChannelResume).not.toHaveBeenCalledWith(expect.objectContaining({ position: 0 }));
  });

  // An ended pipeline stays terminal on webOS, so playing again needs a fresh element.
  describe('after the end', () => {
    let ended: HTMLVideoElement;
    beforeEach(() => {
      HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
      HTMLMediaElement.prototype.pause = vi.fn();
      HTMLMediaElement.prototype.load = vi.fn();
      ended = document.createElement('video');
      Object.defineProperty(ended, 'duration', { value: 1800, configurable: true });
      Object.defineProperty(ended, 'paused', { get: () => true, configurable: true });
      Object.defineProperty(ended, 'currentTime', { value: 1800, writable: true, configurable: true });
      container.appendChild(ended);
      player.init(ended);
      player.play(0);
      ended.dispatchEvent(new Event('ended'));
    });
    const fresh = () => container.querySelector('video')!;

    it('OK plays the file again from the start on a fresh element', async () => {
      player.handleAction('select');
      await flush();
      expect(fresh()).not.toBe(ended);
      expect(fresh().src).toContain('/movies/m1.mkv');
      Object.defineProperty(fresh(), 'duration', { value: 1800, configurable: true });
      fresh().dispatchEvent(new Event('loadedmetadata'));
      expect(fresh().currentTime).toBe(0);
    });

    it('a seek plays the file again from its target on a fresh element', async () => {
      player.handleAction('left');
      commitSeek();
      await flush();
      expect(fresh()).not.toBe(ended);
      Object.defineProperty(fresh(), 'duration', { value: 1800, configurable: true });
      fresh().dispatchEvent(new Event('loadedmetadata'));
      expect(fresh().currentTime).toBeGreaterThan(1700);
      expect(fresh().currentTime).toBeLessThan(1800);
    });
  });

  it('starts no point when the live preview stops', () => {
    player.enterLivePreview();
    player.play(0);
    video.currentTime = 120;
    player.stop();
    expect(StorageService.setChannelResume).not.toHaveBeenCalled();
  });

  it('starts no point while browsing in the live preview, but keeps one up to date', () => {
    player.enterLivePreview();
    player.play(0);
    video.currentTime = 120;
    vi.advanceTimersByTime(CONFIG.CATCHUP.CHECKPOINT_INTERVAL);
    video.dispatchEvent(new Event('timeupdate'));
    expect(StorageService.setChannelResume).not.toHaveBeenCalled();

    vi.mocked(StorageService.getChannelResume).mockReturnValue({
      channelKey: channelKey(MOVIE), position: 60, duration: 1800, updatedAt: 1,
    });
    vi.advanceTimersByTime(CONFIG.CATCHUP.CHECKPOINT_INTERVAL);
    video.dispatchEvent(new Event('timeupdate'));
    expect(StorageService.setChannelResume).toHaveBeenLastCalledWith(
      expect.objectContaining({ position: 120 }));
  });

  it('resumes where the file was left and saves the new point on stop', () => {
    vi.mocked(StorageService.getChannelResume).mockReturnValue({
      channelKey: channelKey(MOVIE), position: 600, duration: 1800, updatedAt: 1,
    });
    player.play(0);
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(video.currentTime).toBe(600);

    press('right', 3);
    commitSeek();
    player.stop();
    expect(StorageService.setChannelResume).toHaveBeenLastCalledWith(expect.objectContaining({
      channelKey: channelKey(MOVIE), position: 630, duration: 1800,
    }));
  });

  it('saves the point when paused and when switching channels', () => {
    player.play(0);
    video.currentTime = 120;
    player.handleAction('select');
    expect(StorageService.setChannelResume).toHaveBeenLastCalledWith(
      expect.objectContaining({ position: 120 }));

    video.currentTime = 150;
    playlistMock.getByIndex.mockReturnValue(CHANNEL);
    player.play(1);
    expect(StorageService.setChannelResume).toHaveBeenLastCalledWith(
      expect.objectContaining({ channelKey: channelKey(MOVIE), position: 150 }));
  });
});

describe('Player live playback', () => {
  it('shows, pauses and resumes plain live on OK, then hides manual info before leaving', () => {
    remoteKeys();
    player.play(0);
    player.hideOSD();
    player.handleAction('select');
    expect(video.paused).toBe(false);
    expect(player['osd'].isVisible()).toBe(true);
    player.handleAction('select');
    expect(video.paused).toBe(true);
    player.handleAction('select');
    expect(video.paused).toBe(false);
    expect(player.hideOsdForBack()).toBe(true);
    expect(player['osd'].isVisible()).toBe(false);
    expect(player.hideOsdForBack()).toBe(false);
    player.handleAction('select');
    player.play(1);
    expect(player.hideOsdForBack()).toBe(true);
  });

  it('does not seek a plain live stream just because it reports a finite duration', () => {
    player.play(0);
    player.handleAction('right');
    commitSeek();
    expect(video.currentTime).toBe(0);
  });

  it('hides automatic live info before Back can stop playback', () => {
    player.play(0);
    remoteKeys();
    expect(container.querySelector('#player-osd')!.classList.contains('hidden')).toBe(false);
    expect(player.hideOsdForBack()).toBe(true);
    expect(player.hideOsdForBack()).toBe(false);
  });

  it('has no seek bar and is not seekable', () => {
    player.play(0); // live, no catch-up
    expect(player.canSeek()).toBe(false);
    expect(container.querySelector('[data-seekbar]')).toBeNull();
  });

  it('clears the visible index when the playing channel is hidden', () => {
    const onPlaybackChanged = vi.fn();
    player = new Player(container, vi.fn(), onPlaybackChanged);
    player.init(video);
    player.play(0);
    playlistMock.resolveChannelKey.mockReturnValue(null);

    player.syncCurrentIndex();

    expect(player.getCurrentIndex()).toBe(-1);
    expect(player.getCurrentChannel()).toBe(CHANNEL);
    expect(onPlaybackChanged).toHaveBeenLastCalledWith(-1, null);
  });

  it('keeps a guarded catch-up unnamed after a relock rebinds it to an unguarded copy', () => {
    const locked = { ...CHANNEL, group: 'Locked', playlistIds: ['p1'] };
    const open = { ...CHANNEL, name: 'Open', group: 'Open', playlistIds: ['p1'] };
    playlistMock.getByIndex.mockReturnValue(locked);
    player.play(0, CATCHUP);
    // The relock conceals the locked copy; the list resolves the shared key to the other.
    playlistMock.resolveChannelKey.mockReturnValue({ channel: open, channelIndex: 1 });
    player.syncCurrentIndex();
    expect(player.getCurrentChannel()).toBe(open);

    const protects = vi.spyOn(ParentalControlService, 'protects').mockImplementation(request =>
      request.parents.some(parent => parent.kind === 'live-group' && parent.groupKey === groupKeyOf(locked as never)));
    const enabled = vi.spyOn(ParentalControlService, 'enabled', 'get').mockReturnValue(true);
    try {
      expect(guardedPlaying(player.playingSummary()!)).toBe(true);
    } finally {
      protects.mockRestore();
      enabled.mockRestore();
    }
  });

  it('ignores the outgoing stream\'s state until the new source is attached', async () => {
    playlistMock.channels = [{}, {}];
    // Left over from the channel that just failed; the next load has not
    // reached the element yet (webOS probes the content type first).
    Object.assign(video, { readyState: 0, networkState: 3 });
    player.play(0);
    await flush();
    playlistMock.getByIndex.mockClear();
    healthMock.recordPlaybackFailure.mockClear();

    vi.advanceTimersByTime(CONFIG.PLAYER.STARTUP_TIMEOUT);

    expect(healthMock.recordPlaybackFailure).not.toHaveBeenCalled();
    expect(playlistMock.getByIndex).not.toHaveBeenCalled();
  });

  it('leaves a live stream that never starts to the stall watchdog', async () => {
    playlistMock.channels = [{}, {}];
    Object.assign(video, { readyState: 0, networkState: 2 });
    player.play(0);
    await flush();
    video.dispatchEvent(new Event('loadstart'));
    playlistMock.getByIndex.mockClear();
    healthMock.recordPlaybackFailure.mockClear();

    vi.advanceTimersByTime(CONFIG.PLAYER.STARTUP_TIMEOUT * 2);

    expect(playlistMock.getByIndex).not.toHaveBeenCalled();
    expect(healthMock.recordPlaybackFailure).not.toHaveBeenCalled();
  });

  it('starts the stall watchdog with playback on webOS', async () => {
    const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Web0S; Linux/SmartTV) Chrome/53.0');
    onTestFinished(() => ua.mockRestore());
    Object.defineProperties(video, {
      paused: { get: () => true, configurable: true },
      readyState: { value: 0, configurable: true },
      networkState: { value: 2, configurable: true },
    });
    const reload = vi.spyOn(player as unknown as { reloadCurrentStream(): void }, 'reloadCurrentStream')
      .mockImplementation(() => {});
    player.play(0);
    await flush();

    vi.advanceTimersByTime(
      CONFIG.PLAYER.STALL_POLL_MS * (CONFIG.PLAYER.STALL_FREEZE_TICKS + 1),
    );
    expect(reload).toHaveBeenCalledOnce();
  });

  it('detects a stalled initial load even while autoplay has not unpaused the video', async () => {
    Object.defineProperties(video, {
      paused: { get: () => true, configurable: true },
      readyState: { value: 0, configurable: true },
      networkState: { value: 2, configurable: true },
    });
    player.play(0);
    await flush();
    const reload = vi.spyOn(player as unknown as { reloadCurrentStream(): void }, 'reloadCurrentStream')
      .mockImplementation(() => {});
    const watchdog = (player as unknown as { stallWatchdog: { start(): void } }).stallWatchdog;
    watchdog.start();

    vi.advanceTimersByTime(
      CONFIG.PLAYER.STALL_POLL_MS * (CONFIG.PLAYER.STALL_FREEZE_TICKS + 1),
    );
    expect(reload).toHaveBeenCalledOnce();
  });

  it('leaves a stall during a Luna start to the Luna deadline', async () => {
    Object.defineProperties(video, {
      readyState: { value: 0, configurable: true },
      networkState: { value: 2, configurable: true },
    });
    player.play(0);
    await flush();
    const pipeline = (player as unknown as { pipeline: { isLunaStarting(): boolean } }).pipeline;
    const starting = vi.spyOn(pipeline, 'isLunaStarting').mockReturnValue(true);
    const reload = vi.spyOn(player as unknown as { reloadCurrentStream(): void }, 'reloadCurrentStream')
      .mockImplementation(() => {});
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    const watchdog = (player as unknown as { stallWatchdog: { start(): void } }).stallWatchdog;
    watchdog.start();
    const freeze = CONFIG.PLAYER.STALL_POLL_MS * CONFIG.PLAYER.STALL_FREEZE_TICKS;

    vi.advanceTimersByTime(freeze * 2);
    expect(reload).not.toHaveBeenCalled();
    const held = info.mock.calls.map(args => args.join(' '))
      .filter(text => text.includes('event=playback.luna.stall.held'));
    expect(held).toHaveLength(1);
    expect(held[0]).toContain('reloads=0/3');

    // Fallen back to the element: its stall reloads with the full budget.
    starting.mockReturnValue(false);
    vi.advanceTimersByTime(freeze);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('gives the element a whole freeze window after a Luna fallback', async () => {
    Object.defineProperties(video, {
      readyState: { value: 0, configurable: true },
      networkState: { value: 2, configurable: true },
    });
    player.play(0);
    await flush();
    const internals = player as unknown as {
      pipeline: { isLunaStarting(): boolean; callbacks: { onPlaybackPathChange(): void } };
      stallWatchdog: { start(): void };
    };
    const starting = vi.spyOn(internals.pipeline, 'isLunaStarting').mockReturnValue(true);
    const reload = vi.spyOn(player as unknown as { reloadCurrentStream(): void }, 'reloadCurrentStream')
      .mockImplementation(() => {});
    internals.stallWatchdog.start();
    // The first tick takes the baseline; the rest count frozen.
    vi.advanceTimersByTime(CONFIG.PLAYER.STALL_POLL_MS * CONFIG.PLAYER.STALL_FREEZE_TICKS);

    // The Luna deadline fires just before the tick that completes the freeze.
    starting.mockReturnValue(false);
    internals.pipeline.callbacks.onPlaybackPathChange();
    vi.advanceTimersByTime(CONFIG.PLAYER.STALL_POLL_MS);
    expect(reload).not.toHaveBeenCalled();

    vi.advanceTimersByTime(CONFIG.PLAYER.STALL_POLL_MS * (CONFIG.PLAYER.STALL_FREEZE_TICKS - 1));
    expect(reload).toHaveBeenCalledOnce();
  });

  it('keeps a recovery reload after a Luna fallback on the element', async () => {
    player.play(0);
    await flush();
    const pipeline = (player as unknown as {
      pipeline: { load(url: string, extras: unknown, opts?: { reload?: boolean }): void };
    }).pipeline;
    const load = vi.spyOn(pipeline, 'load');
    vi.spyOn(player as unknown as { recreateVideoEl(): void }, 'recreateVideoEl')
      .mockImplementation(() => {});
    (player as unknown as { reloadCurrentStream(): void }).reloadCurrentStream();
    expect(load.mock.calls[0][2]).toEqual(expect.objectContaining({ reload: true }));
  });

  it('does not retry a live stream the user pauses after playback starts', async () => {
    Object.defineProperties(video, {
      paused: { get: () => true, configurable: true },
      readyState: { value: 0, configurable: true },
      networkState: { value: 2, configurable: true },
    });
    player.play(0);
    await flush();
    video.dispatchEvent(new Event('playing'));
    const reload = vi.spyOn(player as unknown as { reloadCurrentStream(): void }, 'reloadCurrentStream')
      .mockImplementation(() => {});
    const watchdog = (player as unknown as { stallWatchdog: { start(): void } }).stallWatchdog;
    watchdog.start();

    vi.advanceTimersByTime(
      CONFIG.PLAYER.STALL_POLL_MS * CONFIG.PLAYER.STALL_FREEZE_TICKS * 2,
    );
    expect(reload).not.toHaveBeenCalled();
  });

  it('logs the Luna stream URL, not the placeholder, on a Luna playback error', () => {
    playlistMock.channels = [{}, {}];
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    Object.defineProperty(video, 'currentSrc', {
      configurable: true, get: () => `http://app/${CONFIG.PLAYER.LUNA_MEDIA_PLACEHOLDER}`,
    });
    container.appendChild(video);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    player.init(video);
    const pipeline = (player as unknown as { pipeline: { lunaStreamUrl(): string } }).pipeline;
    vi.spyOn(pipeline, 'lunaStreamUrl').mockReturnValue('http://host/live/u/p/1.m3u8');
    player.play(0);

    video.dispatchEvent(new Event('error'));

    const line = error.mock.calls.map(args => args.join(' '))
      .find(text => text.includes('event=playback.video.error'));
    expect(line).toContain(diagnosticStreamUrl('http://host/live/u/p/1.m3u8'));
    expect(line).not.toContain(CONFIG.PLAYER.LUNA_MEDIA_PLACEHOLDER);
  });

  it('logs the channel URL, not the placeholder, on an error after a Luna fallback', () => {
    playlistMock.channels = [{}, {}];
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    // The restored element keeps the placeholder as currentSrc until its next
    // resource selection.
    Object.defineProperty(video, 'currentSrc', {
      configurable: true, get: () => `file:///app/${CONFIG.PLAYER.LUNA_MEDIA_PLACEHOLDER}`,
    });
    container.appendChild(video);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    player.init(video);
    player.play(0);

    video.dispatchEvent(new Event('error'));

    const line = error.mock.calls.map(args => args.join(' '))
      .find(text => text.includes('event=playback.video.error'));
    expect(line).toContain(diagnosticStreamUrl(CHANNEL.url));
    expect(line).not.toContain(CONFIG.PLAYER.LUNA_MEDIA_PLACEHOLDER);
  });

  it('hands a channel that never started to the next header step instead of reconnecting', () => {
    playlistMock.channels = [{}, {}];
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    player.init(video);
    const pipeline = (player as unknown as { pipeline: { escalate(): boolean } }).pipeline;
    const retry = vi.spyOn(pipeline, 'escalate').mockReturnValue(true);
    player.play(0);

    video.dispatchEvent(new Event('error'));

    expect(retry).toHaveBeenCalledOnce();
    expect(error.mock.calls.map(args => args.join(' ')).join('\n'))
      .not.toContain('event=playback.video.error');

    retry.mockClear();
    video.dispatchEvent(new Event('playing'));
    video.dispatchEvent(new Event('error'));
    expect(retry).not.toHaveBeenCalled();
    expect(error.mock.calls.map(args => args.join(' ')).join('\n'))
      .toContain('event=playback.video.error');
  });

  it('reopens a proxied stream that had played once, then takes the normal error path', () => {
    playlistMock.channels = [{}, {}];
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    player.init(video);
    const internals = player as unknown as {
      pipeline: { isProxied(): boolean };
      reloadCurrentStream(): void;
    };
    vi.spyOn(internals.pipeline, 'isProxied').mockReturnValue(true);
    const reload = vi.spyOn(internals, 'reloadCurrentStream').mockImplementation(() => {});
    player.play(0);
    video.dispatchEvent(new Event('playing'));

    video.dispatchEvent(new Event('error'));

    expect(reload).toHaveBeenCalledOnce();
    expect(warn.mock.calls.map(args => args.join(' ')).join('\n'))
      .toContain('event=playback.proxy.reopen');
    expect(error.mock.calls.map(args => args.join(' ')).join('\n'))
      .not.toContain('event=playback.video.error');

    video.dispatchEvent(new Event('error'));
    expect(reload).toHaveBeenCalledOnce();
    expect(error.mock.calls.map(args => args.join(' ')).join('\n'))
      .toContain('event=playback.video.error');
  });

  it('does not reopen a proxy session for a stream that never started', () => {
    playlistMock.channels = [{}, {}];
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    player.init(video);
    const internals = player as unknown as {
      pipeline: { isProxied(): boolean };
      reloadCurrentStream(): void;
      onStartupFailure(failure: 'unsupported', probe: { readyState: number; networkState: number }, ms: number): void;
    };
    vi.spyOn(internals.pipeline, 'isProxied').mockReturnValue(true);
    const reload = vi.spyOn(internals, 'reloadCurrentStream').mockImplementation(() => {});
    player.play(0);

    internals.onStartupFailure('unsupported', { readyState: 0, networkState: 2 }, 10000);

    expect(reload).not.toHaveBeenCalled();
    expect(warn.mock.calls.map(args => args.join(' ')).join('\n'))
      .not.toContain('event=playback.proxy.reopen');
    expect(error.mock.calls.map(args => args.join(' ')).join('\n'))
      .toContain('event=playback.video.error');
  });

  it('treats the proxy step a played Luna stream moved to as unstarted', () => {
    playlistMock.channels = [{}, {}];
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    player.init(video);
    const internals = player as unknown as {
      pipeline: {
        isProxied(): boolean; isHeaderChain(): boolean;
        callbacks: { onStepRestarted(): void };
      };
      reloadCurrentStream(): void;
      startupWatchdog: { start(): void };
    };
    vi.spyOn(internals.pipeline, 'isProxied').mockReturnValue(true);
    vi.spyOn(internals.pipeline, 'isHeaderChain').mockReturnValue(true);
    const reload = vi.spyOn(internals, 'reloadCurrentStream').mockImplementation(() => {});
    const watchdog = vi.spyOn(internals.startupWatchdog, 'start');
    player.play(0);
    video.dispatchEvent(new Event('playing'));
    watchdog.mockClear();

    internals.pipeline.callbacks.onStepRestarted();
    expect(watchdog).toHaveBeenCalled();
    playlistMock.getByIndex.mockClear();
    video.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(2000);

    expect(reload).not.toHaveBeenCalled();
    expect(warn.mock.calls.map(args => args.join(' ')).join('\n'))
      .not.toContain('event=playback.proxy.reopen');
    expect(playlistMock.getByIndex).not.toHaveBeenCalledWith(1);
    expect(error.mock.calls.map(args => args.join(' ')).join('\n'))
      .toMatch(/event=playback\.recovery\.exhausted .*chain=unstarted/);
  });

  it('reconnects a live channel that played when its reload finds the source gone', () => {
    playlistMock.channels = [{}, {}];
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    player.init(video);
    const internals = player as unknown as {
      reloadCurrentStream(): void;
      onStartupFailure(failure: 'unsupported', probe: { readyState: number; networkState: number }, ms: number): void;
    };
    player.play(0);
    video.dispatchEvent(new Event('playing'));
    internals.reloadCurrentStream();
    playlistMock.getByIndex.mockClear();

    internals.onStartupFailure('unsupported', { readyState: 0, networkState: 3 }, 500);
    vi.advanceTimersByTime(2000);

    expect(playlistMock.getByIndex).not.toHaveBeenCalledWith(1);
    expect(warn.mock.calls.map(args => args.join(' ')).join('\n'))
      .toMatch(/event=playback\.recovery\.reload .*cause=error .*reloads=1\//);
  });

  it('gives up on a header channel no step started instead of rerunning its chain', () => {
    playlistMock.channels = [{}, {}];
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    player.init(video);
    const pipeline = (player as unknown as { pipeline: { isHeaderChain(): boolean } }).pipeline;
    vi.spyOn(pipeline, 'isHeaderChain').mockReturnValue(true);
    player.play(0);
    playlistMock.getByIndex.mockClear();

    video.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(2000);

    expect(container.querySelector('video')).toBe(video);
    expect(playlistMock.getByIndex).not.toHaveBeenCalledWith(1);
    expect(error.mock.calls.map(args => args.join(' ')).join('\n'))
      .toMatch(/event=playback\.recovery\.exhausted .*cause=error .*chain=unstarted/);
  });

  it('fails a channel only the proxy could play at once when the proxy is unavailable', async () => {
    playlistMock.channels = [{}, {}];
    playlistMock.getByIndex.mockReturnValue({ ...CHANNEL, httpHeaders: { Referer: 'http://host/' } });
    vi.mocked(StorageService.getHeaderPlayback).mockReturnValue('proxy');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      player.play(0);
      await vi.waitFor(() => expect(warn.mock.calls.map(args => args.join(' ')).join('\n'))
        .toContain('event=playback.chain.stopped'));
      playlistMock.getByIndex.mockClear();
      vi.advanceTimersByTime(10000);

      expect(warn.mock.calls.map(args => args.join(' ')).join('\n'))
        .not.toContain('event=playback.recovery.reload');
      expect(error.mock.calls.map(args => args.join(' ')).join('\n')
        .match(/event=playback\.video\.error/g)).toHaveLength(1);
      expect(playlistMock.getByIndex).not.toHaveBeenCalledWith(1);
    } finally {
      vi.mocked(StorageService.getHeaderPlayback).mockReturnValue('off');
    }
  });

  it('escalates a header chain before replaying a URI-transport TS over PLEX', async () => {
    playlistMock.channels = [{}, {}];
    Object.assign(video, { readyState: 0, networkState: 2 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const internals = player as unknown as {
      pipeline: { retryTsOnPlex(): boolean; escalate(): boolean };
    };
    const retry = vi.spyOn(internals.pipeline, 'retryTsOnPlex').mockReturnValue(true);
    const escalate = vi.spyOn(internals.pipeline, 'escalate').mockReturnValue(true);
    player.play(0);
    await flush();
    playlistMock.getByIndex.mockClear();

    video.dispatchEvent(new Event('error'));
    expect(escalate).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();

    escalate.mockReturnValue(false);
    video.dispatchEvent(new Event('error'));
    expect(retry).toHaveBeenCalledOnce();
    expect(playlistMock.getByIndex).not.toHaveBeenCalled();
  });

  it('marks a channel whose playlist allows one connection as single-connection', async () => {
    noteConnectionLimit('pl1', 1);
    const channel = { ...CHANNEL_NO_CATCHUP, playlistIds: ['pl1'] };
    playlistMock.getByIndex.mockReturnValue(channel);
    playlistMock.resolveChannelKey.mockReturnValue({ channel, channelIndex: 0 });
    const internals = player as unknown as { pipeline: { load: (...args: unknown[]) => void } };
    const load = vi.spyOn(internals.pipeline, 'load');
    player.play(0);
    await flush();
    expect(load.mock.calls.at(-1)?.[2]).toMatchObject({ singleConnection: true });

    noteConnectionLimit('pl1', 2);
    player.play(0);
    await flush();
    expect(load.mock.calls.at(-1)?.[2]).not.toMatchObject({ singleConnection: true });
  });

  it('reloads a live TS that lost its connection soon after it started over PLEX', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const internals = player as unknown as {
      pipeline: { noteTsFailure(): boolean };
      reloadCurrentStream(): void;
    };
    const note = vi.spyOn(internals.pipeline, 'noteTsFailure').mockReturnValue(true);
    const reload = vi.spyOn(internals, 'reloadCurrentStream').mockImplementation(() => {});
    player.play(0);
    await flush();
    video.dispatchEvent(new Event('playing'));

    video.dispatchEvent(new Event('ended'));
    expect(note).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();

    note.mockReturnValue(false);
    reload.mockClear();
    video.dispatchEvent(new Event('error'));
    expect(note).toHaveBeenCalledTimes(2);
    expect(reload).not.toHaveBeenCalled();
  });

  it('escalates a header chain whose stream ended before it started', async () => {
    Object.assign(video, { readyState: 0, networkState: 2 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const internals = player as unknown as {
      pipeline: { escalate(): boolean };
      errorRetryPending: boolean;
    };
    const escalate = vi.spyOn(internals.pipeline, 'escalate').mockReturnValue(true);
    player.play(0);
    await flush();

    video.dispatchEvent(new Event('ended'));

    expect(escalate).toHaveBeenCalledOnce();
    expect(internals.errorRetryPending).toBe(false);
  });

  it('reconnects a live stream that ended, as a lost connection', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const internals = player as unknown as { errorRetryPending: boolean };
    player.play(0);
    await flush();
    video.dispatchEvent(new Event('playing'));

    video.dispatchEvent(new Event('ended'));

    expect(internals.errorRetryPending).toBe(true);
    expect(warn.mock.calls.map(args => args.join(' ')).filter(text => text.includes('event=playback.live.ended')))
      .toHaveLength(1);
  });

  it.each([
    ['catch-up', true],
    ['VOD', false],
  ])('leaves a %s startup failure to its own retries, not a PLEX replay', async (_case, catchup) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const internals = player as unknown as {
      pipeline: { retryTsOnPlex(): boolean; escalate(): boolean };
      onStartupFailure(failure: 'unsupported', probe: { readyState: number; networkState: number }, ms: number): void;
    };
    const retry = vi.spyOn(internals.pipeline, 'retryTsOnPlex').mockReturnValue(true);
    vi.spyOn(internals.pipeline, 'escalate').mockReturnValue(false);
    if (catchup) {
      player.play(0, CATCHUP);
    } else {
      player.playVod({
        url: 'http://host/movie/u/p/10.ts', title: 'Movie One', poster: '', accountId: 'x1', itemId: '10',
        kind: 'vod', resumeSecs: 0, subtitles: [], onBack: vi.fn(),
      });
    }
    await flush();
    internals.onStartupFailure('unsupported', { readyState: 0, networkState: 3 }, 500);
    expect(retry).not.toHaveBeenCalled();
  });

  describe('resuming a title', () => {
    let duration: number;

    async function resumeAt600(length: number): Promise<void> {
      duration = length;
      Object.defineProperty(video, 'duration', { configurable: true, get: () => duration });
      Object.defineProperty(video, 'readyState', { configurable: true, get: () => 1 });
      player.playVod({
        url: 'http://host/movie/u/p/10.mp4', title: 'Movie One', poster: '', accountId: 'x1', itemId: '10',
        kind: 'vod', resumeSecs: 600, subtitles: [], onBack: vi.fn(),
      });
      await flush();
      video.dispatchEvent(new Event('durationchange'));
      expect(video.currentTime).toBe(0);
      video.dispatchEvent(new Event('loadedmetadata'));
    }

    it('starts from the metadata that brings its length', async () => {
      await resumeAt600(3600);
      expect(video.currentTime).toBe(600);
    });

    it.each([NaN, Infinity, 0])('waits for a length that is %d in the metadata', async (unknown) => {
      await resumeAt600(unknown);
      expect(video.currentTime).toBe(0);

      duration = 3600;
      video.dispatchEvent(new Event('durationchange'));
      expect(video.currentTime).toBe(600);

      // Later changes of the length leave the viewer where they are.
      video.currentTime = 900;
      duration = 3601;
      video.dispatchEvent(new Event('durationchange'));
      expect(video.currentTime).toBe(900);
    });

    it('waits for the metadata of a title that follows one without a length', async () => {
      await resumeAt600(Infinity);
      video.dispatchEvent(new Event('loadstart'));
      await resumeAt600(3600);
      expect(video.currentTime).toBe(600);
    });

    it('does not go back from the end of a title that gets its length there', async () => {
      await resumeAt600(Infinity);
      video.currentTime = 3600;
      duration = 3600;
      video.dispatchEvent(new Event('durationchange'));
      expect(video.currentTime).toBe(3600);
    });
  });

  it('marks a VOD title whose account allows one connection as single-connection', async () => {
    noteConnectionLimit('x1', 1);
    const internals = player as unknown as { pipeline: { load: (...args: unknown[]) => void } };
    const load = vi.spyOn(internals.pipeline, 'load');
    player.playVod({
      url: 'http://host/movie/u/p/10.ts', title: 'Movie One', poster: '', accountId: 'x1', itemId: '10',
      kind: 'vod', resumeSecs: 0, subtitles: [], onBack: vi.fn(),
    });
    await flush();
    expect(load.mock.calls.at(-1)?.[2]).toMatchObject({ direct: true, singleConnection: true });
  });

  it.each([
    ['hidden', false],
    ['on catch-up', true],
  ])('leaves an early end alone while %s', async (_case, catchup) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const internals = player as unknown as {
      pipeline: { noteTsFailure(): boolean };
      reloadCurrentStream(): void;
      hidden: boolean;
    };
    const note = vi.spyOn(internals.pipeline, 'noteTsFailure').mockReturnValue(true);
    const reload = vi.spyOn(internals, 'reloadCurrentStream').mockImplementation(() => {});
    vi.spyOn(player as unknown as { onEnded(): void }, 'onEnded').mockImplementation(() => {});
    vi.spyOn(player as unknown as { suspendCurrentChannel(): void }, 'suspendCurrentChannel')
      .mockImplementation(() => {});
    if (catchup) player.play(0, CATCHUP);
    else player.play(0);
    await flush();
    if (!catchup) internals.hidden = true;

    video.dispatchEvent(new Event('ended'));

    expect(note).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('leaves a header step that hangs to the startup watchdog, which escalates it', async () => {
    playlistMock.channels = [{}, {}];
    Object.assign(video, { readyState: 0, networkState: 2 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const internals = player as unknown as {
      pipeline: { isHeaderChain(): boolean; canEscalate(): boolean; escalate(): boolean };
      stallWatchdog: { start(): void };
    };
    vi.spyOn(internals.pipeline, 'isHeaderChain').mockReturnValue(true);
    vi.spyOn(internals.pipeline, 'canEscalate').mockReturnValue(true);
    const escalate = vi.spyOn(internals.pipeline, 'escalate').mockReturnValue(true);
    player.play(0);
    await flush();
    video.dispatchEvent(new Event('loadstart'));
    internals.stallWatchdog.start();
    playlistMock.getByIndex.mockClear();

    vi.advanceTimersByTime(CONFIG.PLAYER.STALL_POLL_MS * (CONFIG.PLAYER.STALL_FREEZE_TICKS + 1));
    expect(escalate).not.toHaveBeenCalled();
    expect(playlistMock.getByIndex).not.toHaveBeenCalled();

    vi.advanceTimersByTime(CONFIG.PLAYER.STARTUP_TIMEOUT);
    expect(escalate).toHaveBeenCalled();
    expect(playlistMock.getByIndex).not.toHaveBeenCalled();
  });

  it('gives up on a hanging header chain with no step left, without rerunning it', async () => {
    playlistMock.channels = [{}, {}];
    Object.assign(video, { readyState: 0, networkState: 2 });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const internals = player as unknown as {
      pipeline: { isHeaderChain(): boolean; canEscalate(): boolean };
      stallWatchdog: { start(): void };
      reloadCurrentStream(): void;
    };
    vi.spyOn(internals.pipeline, 'isHeaderChain').mockReturnValue(true);
    vi.spyOn(internals.pipeline, 'canEscalate').mockReturnValue(false);
    const reload = vi.spyOn(internals, 'reloadCurrentStream');
    player.play(0);
    await flush();
    video.dispatchEvent(new Event('loadstart'));
    internals.stallWatchdog.start();
    playlistMock.getByIndex.mockClear();

    vi.advanceTimersByTime(CONFIG.PLAYER.STALL_POLL_MS * (CONFIG.PLAYER.STALL_FREEZE_TICKS + 1));

    expect(reload).not.toHaveBeenCalled();
    expect(playlistMock.getByIndex).not.toHaveBeenCalledWith(1);
    expect(error.mock.calls.map(args => args.join(' ')).join('\n'))
      .toMatch(/event=playback\.recovery\.exhausted .*cause=stall .*chain=unstarted/);
  });

  it('still reconnects a header channel that played before it stalled', () => {
    playlistMock.channels = [{}, {}];
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    player.init(video);
    const pipeline = (player as unknown as { pipeline: { isHeaderChain(): boolean } }).pipeline;
    vi.spyOn(pipeline, 'isHeaderChain').mockReturnValue(true);
    player.play(0);
    video.dispatchEvent(new Event('playing'));
    playlistMock.getByIndex.mockClear();

    video.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(2000);
    const second = container.querySelector('video')!;
    expect(second).not.toBe(video);

    second.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(4000);
    expect(container.querySelector('video')).not.toBe(second);
    expect(playlistMock.getByIndex).not.toHaveBeenCalled();
  });

  it('coalesces errors and reconnects the same channel before stopping on it', async () => {
    playlistMock.channels = [{}, {}];
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    player.init(video);
    player.play(0);
    playlistMock.getByIndex.mockClear();

    for (let i = 0; i < 20; i++) video.dispatchEvent(new Event('error'));
    await flush();
    expect(healthMock.recordPlaybackFailure).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1999);
    expect(container.querySelector('video')).toBe(video);
    vi.advanceTimersByTime(1);
    expect(playlistMock.getByIndex).not.toHaveBeenCalled();

    const first = container.querySelector('video')!;
    first.dispatchEvent(new Event('error'));
    first.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(3999);
    expect(container.querySelector('video')).toBe(first);
    vi.advanceTimersByTime(1);
    const second = container.querySelector('video')!;
    expect(second).not.toBe(first);
    first.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(8000);
    expect(container.querySelector('video')).toBe(second);
    second.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(7999);
    expect(container.querySelector('video')).toBe(second);
    vi.advanceTimersByTime(1);
    const third = container.querySelector('video')!;
    expect(third).not.toBe(second);
    expect(healthMock.recordPlaybackFailure).not.toHaveBeenCalled();

    third.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(2000);

    expect(playlistMock.getByIndex).not.toHaveBeenCalled();
    expect(healthMock.recordPlaybackFailure).toHaveBeenCalledOnce();
    expect(healthMock.recordPlaybackFailure)
      .toHaveBeenCalledWith(CHANNEL, 'playback_error');
    await flush();
    expect(onHealthChanged).toHaveBeenCalledOnce();
  });

  it('reconnects a played live channel on MEDIA_ERR_SRC_NOT_SUPPORTED (code 4)', async () => {
    playlistMock.channels = [{}, {}];
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    player.init(video);
    player.play(0);
    await flush();

    // Channel produces a frame, then server kicks it (e.g. HTTP 403/458 -> code 4).
    video.dispatchEvent(new Event('playing'));
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 4, message: '' } });
    video.dispatchEvent(new Event('error'));
    expect(healthMock.recordPlaybackFailure).not.toHaveBeenCalled();
    expect(container.querySelector('#player-osd .osd-message')?.textContent)
      .toBe(t('player.reconnecting'));

    expect(player.canResyncLive()).toBe(false);
    player.resyncAV();
    expect(container.querySelector('video')).toBe(video);
    vi.advanceTimersByTime(2000);
    const reloaded = container.querySelector('video')!;
    expect(reloaded).not.toBe(video);
    expect(player.canResyncLive()).toBe(false);
    reloaded.dispatchEvent(new Event('playing'));
    expect(player.canResyncLive()).toBe(true);
    expect(healthMock.recordPlaybackFailure).not.toHaveBeenCalled();
  });

  it('keeps reconnecting with capped backoff when set to Unlimited and resets after recovery', async () => {
    playlistMock.channels = [{}, {}];
    vi.mocked(StorageService.getLiveReconnectAttempts)
      .mockReturnValueOnce(CONFIG.PLAYER.LIVE_RECONNECT_UNLIMITED);
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    player.init(video);
    player.play(0);
    await flush();

    const expectedDelays = [2000, 4000, 8000, 15000, 15000];
    let current = video;
    for (const delay of expectedDelays) {
      current.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(delay - 1);
      expect(container.querySelector('video')).toBe(current);
      vi.advanceTimersByTime(1);
      const next = container.querySelector('video')!;
      expect(next).not.toBe(current);
      current = next;
    }
    expect(healthMock.recordPlaybackFailure).not.toHaveBeenCalled();

    // A brief burst or long freeze does not reset backoff; continuous playback does.
    Object.defineProperty(current, 'paused', { configurable: true, value: false });
    Object.defineProperty(current, 'currentTime', { configurable: true, value: 1 });
    current.dispatchEvent(new Event('playing'));
    current.dispatchEvent(new Event('timeupdate'));
    vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_STABLE_MS);
    Object.defineProperty(current, 'currentTime', { configurable: true, value: 2 });
    current.dispatchEvent(new Event('timeupdate'));
    current.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(14999);
    expect(container.querySelector('video')).toBe(current);
    vi.advanceTimersByTime(1);
    current = container.querySelector('video')!;

    // Continuous forward playback across LIVE_RECONNECT_STABLE_MS resets backoff to 2s.
    Object.defineProperty(current, 'paused', { configurable: true, value: false });
    Object.defineProperty(current, 'currentTime', { configurable: true, value: 1 });
    current.dispatchEvent(new Event('playing'));
    current.dispatchEvent(new Event('timeupdate'));
    for (let s = 2; s <= 11; s++) {
      vi.advanceTimersByTime(1000);
      Object.defineProperty(current, 'currentTime', { configurable: true, value: s });
      current.dispatchEvent(new Event('timeupdate'));
    }
    current.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(1999);
    expect(container.querySelector('video')).toBe(current);
    vi.advanceTimersByTime(1);
    expect(container.querySelector('video')).not.toBe(current);
    expect(healthMock.recordPlaybackFailure).not.toHaveBeenCalled();
  });

  it('stops a pending Unlimited reconnect on suspend and re-tunes on resume', async () => {
    playlistMock.channels = [{}, {}];
    vi.mocked(StorageService.getLiveReconnectAttempts)
      .mockReturnValueOnce(CONFIG.PLAYER.LIVE_RECONNECT_UNLIMITED);
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    player.init(video);
    player.play(0);
    await flush();

    // Error arrives while element is paused (as on a 403/458 kick reload), then app hides.
    video.dispatchEvent(new Event('error'));
    player.suspend();
    const suspendedEl = container.querySelector('video')!;
    expect(suspendedEl).not.toBe(video);

    // No background reloads fire while suspended.
    vi.advanceTimersByTime(30000);
    expect(container.querySelector('video')).toBe(suspendedEl);
    expect(suspendedEl.getAttribute('src')).toBeNull();

    // Returning to the foreground re-tunes the channel.
    player.resume();
    await flush();
    expect(container.querySelector('video')?.src).toContain(CHANNEL.url);
  });

  it('stops an in-flight Unlimited reconnect reload on suspend and re-tunes on resume', async () => {
    playlistMock.channels = [{}, {}];
    vi.mocked(StorageService.getLiveReconnectAttempts)
      .mockReturnValueOnce(CONFIG.PLAYER.LIVE_RECONNECT_UNLIMITED);
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    player.init(video);
    player.play(0);
    await flush();

    // Error -> backoff timer fires -> new element is loading (paused=true, no timer pending).
    video.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(2000);
    const reloadingEl = container.querySelector('video')!;
    expect(reloadingEl).not.toBe(video);

    // App hides while the reload is in flight: must tear down and ignore further errors.
    player.suspend();
    const suspendedEl = container.querySelector('video')!;
    expect(suspendedEl).not.toBe(reloadingEl);

    suspendedEl.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(30000);
    expect(container.querySelector('video')).toBe(suspendedEl);
    expect(suspendedEl.getAttribute('src')).toBeNull();

    // Returning to the foreground re-tunes the channel.
    player.resume();
    await flush();
    expect(container.querySelector('video')?.src).toContain(CHANNEL.url);
  });

  it('re-tunes a paused live channel on resume if it errored while hidden', async () => {
    playlistMock.channels = [{}, {}];
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    player.init(video);
    player.play(0);
    await flush();

    // User pauses a playing live channel, then hides the app.
    video.dispatchEvent(new Event('playing'));
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    player.handleAction('pause');
    Object.defineProperty(video, 'paused', { configurable: true, value: true });
    player.suspend();

    // Stream errors while hidden: must tear down without retrying in background.
    video.dispatchEvent(new Event('error'));
    const tornDown = container.querySelector('video')!;
    expect(tornDown).not.toBe(video);
    expect(tornDown.getAttribute('src')).toBeNull();
    vi.advanceTimersByTime(30000);
    expect(container.querySelector('video')).toBe(tornDown);

    // Returning to the foreground re-tunes and preserves the user's pause once playing.
    player.resume();
    await flush();
    const resumed = container.querySelector('video')!;
    expect(resumed.src).toContain(CHANNEL.url);
    vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
    resumed.dispatchEvent(new Event('playing'));
    await flush();
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
  });

  it('preserves catch-up position and pause state if a paused catch-up errors while hidden', async () => {
    const catchupChannel = {
      ...CHANNEL,
      catchup: 'default',
      catchupSource: 'http://host/catchup?start=${start}&end=${end}',
    };
    playlistMock.channels = [catchupChannel];
    playlistMock.getByIndex.mockReturnValue(catchupChannel);
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    player.init(video);
    player.play(0, { title: 'Show', start: 1000, end: 4600, description: '', icon: '', resumeSecs: 30 });
    await flush();

    // Advance to 420s, pause, and hide the app.
    video.dispatchEvent(new Event('playing'));
    Object.defineProperty(video, 'duration', { configurable: true, value: 3600 });
    Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 420 });
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    player.handleAction('pause');
    Object.defineProperty(video, 'paused', { configurable: true, value: true });
    player.suspend();

    // Idle paused connection drops while hidden: torn down immediately with no background retry.
    video.dispatchEvent(new Event('error'));
    const tornDown = container.querySelector('video')!;
    expect(tornDown).not.toBe(video);
    expect(tornDown.getAttribute('src')).toBeNull();
    vi.advanceTimersByTime(30000);
    expect(container.querySelector('video')).toBe(tornDown);

    // Resuming re-tunes, seeks back to 420s (not 30s), and re-pauses once playing.
    player.resume();
    await flush();
    const resumed = container.querySelector('video')!;
    Object.defineProperty(resumed, 'duration', { configurable: true, value: 3600 });
    resumed.dispatchEvent(new Event('loadedmetadata'));
    expect(resumed.currentTime).toBe(420);
    vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
    resumed.dispatchEvent(new Event('playing'));
    await flush();
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
  });

  describe('VOD reconnect', () => {
    const vodBack = vi.fn();
    const startVod = async (url = 'http://host/movie.mp4') => {
      HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
      HTMLMediaElement.prototype.pause = vi.fn();
      HTMLMediaElement.prototype.load = vi.fn();
      vodBack.mockClear();
      vi.mocked(showToast).mockClear();
      const v = document.createElement('video');
      container.appendChild(v);
      player.init(v);
      player.playVod({
        kind: 'vod', accountId: 'acc1', itemId: 'm1', title: 'Movie 1', poster: '',
        url, subtitles: [], resumeSecs: 0, onBack: vodBack,
      });
      await flush();
      return v;
    };
    const at = (el: HTMLVideoElement, seconds: number) => {
      let time = seconds;
      Object.defineProperty(el, 'duration', { configurable: true, value: 3600 });
      Object.defineProperty(el, 'currentTime', {
        configurable: true, get: () => time, set: (s: number) => { time = s; },
      });
    };
    const current = () => container.querySelector('video')!;
    // Plays for real: the picture moves forward and lands where it was.
    const played = (el: HTMLVideoElement) => {
      if (!Object.getOwnPropertyDescriptor(el, 'currentTime')) at(el, 600);
      const paused = Object.getOwnPropertyDescriptor(el, 'paused');
      Object.defineProperty(el, 'paused', { configurable: true, value: false });
      el.dispatchEvent(new Event('playing'));
      const t = el.currentTime;
      el.currentTime = t - 1;
      el.dispatchEvent(new Event('timeupdate'));
      el.currentTime = t;
      el.dispatchEvent(new Event('timeupdate'));
      if (paused) Object.defineProperty(el, 'paused', paused);
      else delete (el as unknown as { paused?: boolean }).paused;
    };

    it('reopens a lost VOD session once, then stays direct without probing', async () => {
      vi.mocked(StorageService.getVodProxy).mockReturnValueOnce(true);
      vi.mocked(probeMedia).mockClear();
      const open = vi.spyOn(proxy, 'openStreamProxy').mockResolvedValueOnce({
        ok: true, token: 'one', url: 'http://127.0.0.1:1/a.mp4',
      }).mockResolvedValueOnce({ ok: true, token: 'two', url: 'http://127.0.0.1:1/b.mp4' });
      const close = vi.spyOn(proxy, 'closeStreamProxy').mockResolvedValue({});
      const off = vi.fn();
      vi.spyOn(proxy, 'observeStreamProxy').mockReturnValue(off);
      vi.spyOn(proxy, 'touchStreamProxy').mockResolvedValue(null);
      onTestFinished(() => { vi.restoreAllMocks(); });
      const v = await startVod();
      expect(v.src).toBe('http://127.0.0.1:1/a.mp4');
      played(v);
      v.dispatchEvent(new Event('error'));
      await flush();
      expect(current().src).toBe('http://127.0.0.1:1/b.mp4');
      expect(close).toHaveBeenCalledWith('one');
      current().dispatchEvent(new Event('error'));
      await flush();
      expect(current().src).toBe('http://host/movie.mp4');
      at(current(), 0);
      current().dispatchEvent(new Event('loadedmetadata'));
      expect(current().currentTime).toBe(600);
      expect(open).toHaveBeenCalledTimes(2);
      expect(off).toHaveBeenCalledTimes(2);
      expect(probeMedia).not.toHaveBeenCalled();
      player.stop();
    });

    it.each(['mp4?q=.m3u8', 'mp4?q=.mpd', 'm3u8', 'mpd'])('keeps %s seek previews on the VOD route', async ext => {
      vi.mocked(StorageService.getVodProxy).mockReturnValueOnce(true);
      const local = 'http://127.0.0.1:1/file';
      vi.spyOn(proxy, 'openStreamProxy').mockResolvedValue({ ok: true, token: 'one', url: local });
      vi.spyOn(proxy, 'closeStreamProxy').mockResolvedValue({});
      vi.spyOn(proxy, 'observeStreamProxy').mockReturnValue(vi.fn());
      onTestFinished(() => { vi.restoreAllMocks(); });
      const v = await startVod('http://host/movie.' + ext);
      played(v);
      vi.mocked(fetch).mockClear();
      player.handleAction('right');
      await vi.advanceTimersByTimeAsync(CONFIG.PLAYER.SEEK_PREVIEW_DEBOUNCE);
      expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual(ext.startsWith('mp4') ? [] : [local]);
      player.stop();
    });

    it('cancels a proxy queued behind MSE teardown until the app resumes', async () => {
      const v = await startVod();
      let finish!: () => void;
      const promise = new Promise<void>(resolve => { finish = resolve; });
      const pipeline = player['pipeline'];
      Object.assign(pipeline, { engine: { destroy: () => promise } });
      vi.mocked(StorageService.getVodProxy).mockReturnValueOnce(true);
      const open = vi.spyOn(proxy, 'openStreamProxy').mockResolvedValue({
        ok: true, token: 'one', url: 'http://127.0.0.1:1/b.mp4',
      });
      vi.spyOn(proxy, 'closeStreamProxy').mockResolvedValue({});
      vi.spyOn(proxy, 'observeStreamProxy').mockReturnValue(vi.fn());
      onTestFinished(() => { vi.restoreAllMocks(); });
      player.playVod({
        kind: 'vod', accountId: 'acc1', itemId: 'm2', title: 'Movie 2', poster: '',
        url: 'http://host/b.mp4', subtitles: [], resumeSecs: 0, onBack: vodBack,
      });
      expect(pipeline.isMseActive()).toBe(true);
      player.suspend();
      finish();
      await flush();
      expect(open).not.toHaveBeenCalled();
      player.resume();
      await flush();
      expect(open).toHaveBeenCalledOnce();
      expect(current()).not.toBe(v);
      expect(current().src).toBe('http://127.0.0.1:1/b.mp4');
      player.stop();
    });

    it.each([false, true])('resumes the proxy at the checkpoint with pending scrub: %s', async scrub => {
      vi.mocked(StorageService.getVodProxy).mockReturnValueOnce(true);
      const open = vi.spyOn(proxy, 'openStreamProxy').mockResolvedValue({
        ok: true, token: 'one', url: 'http://127.0.0.1:1/a.mp4',
      });
      const close = vi.spyOn(proxy, 'closeStreamProxy').mockResolvedValue({});
      vi.spyOn(proxy, 'observeStreamProxy').mockReturnValue(vi.fn());
      onTestFinished(() => { vi.restoreAllMocks(); });
      const v = await startVod();
      played(v);
      await expect(player.setPlaybackRate(1.5)).resolves.toBe(true);
      if (scrub) player.handleAction('right');
      player.suspend();
      expect(close).toHaveBeenCalledWith('one');
      if (scrub) expect(StorageService.setResumePoint).toHaveBeenCalledWith('acc1', 'vod', 'm1', 610, 3600);
      player.resume();
      await flush();
      expect(open).toHaveBeenCalledTimes(2);
      at(current(), 0);
      current().dispatchEvent(new Event('loadedmetadata'));
      expect(current().currentTime).toBe(scrub ? 610 : 600);
      expect(player.getPlaybackRateState().rate).toBe(1.5);
      expect(current().playbackRate).toBe(1.5);
      player.stop();
    });

    it('leaves the point a reconnect holds when the app is hidden during it', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      v.dispatchEvent(new Event('error'));
      expect(vi.mocked(StorageService.setResume)).toHaveBeenLastCalledWith(
        expect.objectContaining({ itemId: 'm1', position: 600 }), expect.anything());
      at(v, 0);
      vi.mocked(StorageService.setResume).mockClear();
      vi.mocked(StorageService.setResumePoint).mockClear();
      player.suspend();
      expect(StorageService.setResume).not.toHaveBeenCalled();
      expect(StorageService.setResumePoint).not.toHaveBeenCalled();
    });

    it('fails at once when the movie never played', async () => {
      const v = await startVod();
      v.dispatchEvent(new Event('error'));
      expect(vodBack).toHaveBeenCalledOnce();
      expect(showToast).toHaveBeenCalledWith(t('player.unableToPlay'));
    });

    it('reloads a played movie where it was, with backoff, until the window runs out', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      const startedAt = Date.now();
      v.dispatchEvent(new Event('error'));

      expect(vodBack).not.toHaveBeenCalled();
      expect(container.querySelector('#player-osd')?.textContent).toContain(t('player.reconnecting'));
      expect(vi.mocked(StorageService.setResume)).toHaveBeenLastCalledWith(
        expect.objectContaining({ itemId: 'm1', position: 600 }), expect.anything());
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS - 1);
      expect(current()).toBe(v);
      vi.advanceTimersByTime(1);
      await flush();
      const reloaded = current();
      expect(reloaded).not.toBe(v);
      at(reloaded, 0);
      reloaded.dispatchEvent(new Event('loadedmetadata'));
      expect(reloaded.currentTime).toBe(600);

      // The server still refuses: each retry waits longer, up to the cap.
      reloaded.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS * 2 - 1);
      expect(current()).toBe(reloaded);
      vi.advanceTimersByTime(1);
      await flush();
      for (let i = 0; i < 100 && !vodBack.mock.calls.length; i++) {
        current().dispatchEvent(new Event('error'));
        vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_MAX_DELAY_MS);
        await flush();
      }
      expect(vodBack).toHaveBeenCalledOnce();
      expect(showToast).toHaveBeenCalledWith(t('player.unableToPlay'));
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(CONFIG.PLAYER.VOD_RECONNECT_WINDOW_MS);
      expect(Date.now() - startedAt)
        .toBeLessThan(CONFIG.PLAYER.VOD_RECONNECT_WINDOW_MS + CONFIG.PLAYER.LIVE_RECONNECT_MAX_DELAY_MS * 2);
    });

    it('starts a new window once the reconnected movie plays steadily', async () => {
      const v = await startVod();
      played(v);
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.VOD_RECONNECT_WINDOW_MS - 5000);
      await flush();
      const reloaded = current();
      reloaded.dispatchEvent(new Event('playing'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_STABLE_MS);
      reloaded.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(10000);
      await flush();
      expect(vodBack).not.toHaveBeenCalled();
      expect(current()).not.toBe(reloaded);
    });

    it('waits for the app to return before reconnecting a movie that failed while hidden', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      player.suspend();
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      expect(vodBack).not.toHaveBeenCalled();
      expect(current()).toBe(v);

      player.resume();
      await flush();
      const reloaded = current();
      expect(reloaded).not.toBe(v);
      at(reloaded, 0);
      reloaded.dispatchEvent(new Event('loadedmetadata'));
      expect(reloaded.currentTime).toBe(600);
      expect(player.isVod()).toBe(true);

      // The server still refuses after the app returns: it keeps retrying,
      // with the outage's backoff, not a fresh one.
      reloaded.dispatchEvent(new Event('error'));
      expect(vodBack).not.toHaveBeenCalled();
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      expect(current()).toBe(reloaded);
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      expect(current()).not.toBe(reloaded);
    });

    it('fails at once when the TV rejects a movie after its first frame', async () => {
      const v = await startVod();
      at(v, 0);
      v.dispatchEvent(new Event('loadeddata'));
      v.dispatchEvent(new Event('playing'));
      Object.defineProperty(v, 'error', { configurable: true, value: { code: 4, message: '' } });
      v.dispatchEvent(new Event('error'));
      expect(vodBack).toHaveBeenCalledOnce();
    });

    it.each([600, 8])('reloads where a scrub from %i seconds during a paused wait landed', async start => {
      const v = await startVod();
      at(v, start);
      played(v);
      Object.defineProperty(v, 'paused', { configurable: true, value: false });
      player.handleAction('pause');
      Object.defineProperty(v, 'paused', { configurable: true, value: true });
      v.dispatchEvent(new Event('error'));
      // The seek completes on the failed element, clearing the pending target.
      player.handleAction('left');
      vi.advanceTimersByTime(CONFIG.PLAYER.SEEK_COMMIT_DELAY);
      v.dispatchEvent(new Event('timeupdate'));
      const target = v.currentTime;
      expect(target).toBe(Math.max(0, start - 10));
      player.handleAction('play');
      await flush();
      const reloaded = current();
      expect(reloaded).not.toBe(v);
      at(reloaded, 0);
      reloaded.dispatchEvent(new Event('loadedmetadata'));
      expect(reloaded.currentTime).toBe(target);
    });

    it('keeps retrying, without a failed-startup error, when a refused reload fires no error event', async () => {
      const errors: string[] = [];
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); });
      const v = await startVod();
      played(v);
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      const refused = current();
      refused.setAttribute('src', 'http://host/movie.mp4');
      refused.dispatchEvent(new Event('loadstart'));
      Object.defineProperty(refused, 'networkState', { configurable: true, value: 3 });
      vi.advanceTimersByTime(CONFIG.PLAYER.STARTUP_POLL_MS * 2);
      expect(errors.join('\n')).not.toContain('event=playback.startup.failed');
      expect(vodBack).not.toHaveBeenCalled();
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS * 2);
      await flush();
      expect(current()).not.toBe(refused);
    });

    it('logs no failed startup for a reconnect reload the server refuses', async () => {
      const errors: string[] = [];
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); });
      const v = await startVod();
      played(v);
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      const refused = current();
      refused.setAttribute('src', 'http://host/movie.mp4');
      refused.dispatchEvent(new Event('loadstart'));
      Object.defineProperty(refused, 'networkState', { configurable: true, value: 3 });
      refused.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.STARTUP_POLL_MS * 4);
      expect(errors.join('\n')).not.toContain('event=playback.startup.failed');
    });

    it('gives a movie kicked while hidden a full window once the app returns', async () => {
      const v = await startVod();
      played(v);
      player.suspend();
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      vi.advanceTimersByTime(CONFIG.PLAYER.VOD_RECONNECT_WINDOW_MS + 60000);
      player.resume();
      await flush();
      current().dispatchEvent(new Event('error'));
      expect(vodBack).not.toHaveBeenCalled();
      expect(container.querySelector('#player-osd')?.textContent).toContain(t('player.reconnecting'));
    });

    it('reloads at the last played position when the failed element cannot say', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      Object.defineProperty(v, 'duration', { configurable: true, value: NaN });
      v.currentTime = 0;
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      const reloaded = current();
      expect(reloaded).not.toBe(v);
      at(reloaded, 0);
      reloaded.dispatchEvent(new Event('loadedmetadata'));
      expect(reloaded.currentTime).toBe(600);
    });

    it('keeps Reconnecting up from the first error while the reload loads', async () => {
      const v = await startVod();
      played(v);
      Object.defineProperty(v, 'paused', { configurable: true, value: false });
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      Object.defineProperty(current(), 'paused', { configurable: true, value: false });
      vi.advanceTimersByTime(StorageService.getPlayerOsdTimeoutMs());
      const osd = container.querySelector('#player-osd')!;
      expect(osd.classList.contains('hidden')).toBe(false);
      expect(osd.textContent).toContain(t('player.reconnecting'));
      expect(osd.querySelector('.osd-channel-name')?.textContent).toBe('Movie 1');
    });

    it('keeps the movie and reconnect message through redraws until playing', async () => {
      const v = await startVod();
      played(v);
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      const reloaded = current();
      at(reloaded, 0);
      const osd = container.querySelector('#player-osd')!;
      for (const event of ['loadedmetadata', 'loadeddata', 'resize']) {
        reloaded.dispatchEvent(new Event(event));
        expect(osd.querySelector('.osd-message')?.textContent).toBe(t('player.reconnecting'));
        expect(osd.querySelector('.osd-channel-name')?.textContent).toBe('Movie 1');
        expect(osd.querySelector('.osd-controls')).toBeNull();
      }
      reloaded.dispatchEvent(new Event('playing'));
      expect(osd.querySelector('.osd-message')).toBeNull();
      expect(osd.querySelector('.osd-controls')).not.toBeNull();
    });

    it('clears Reconnecting once Play has reconnected a paused movie', async () => {
      const v = await startVod();
      played(v);
      Object.defineProperty(v, 'paused', { configurable: true, value: false });
      player.handleAction('pause');
      Object.defineProperty(v, 'paused', { configurable: true, value: true });
      v.dispatchEvent(new Event('error'));
      player.handleAction('play');
      await flush();
      expect(container.querySelector('#player-osd')?.textContent).toContain(t('player.reconnecting'));
      current().dispatchEvent(new Event('playing'));
      expect(container.querySelector('#player-osd')?.textContent).not.toContain(t('player.reconnecting'));
    });

    it('keeps reconnecting after the PIN when the app returns during a backoff', async () => {
      let allowed = true;
      let deferred: (() => void) | null = null;
      const authorize = vi.fn((_item, action: () => void) => {
        if (allowed) { action(); return true; }
        deferred = action;
        return false;
      });
      player = new Player(
        container, vi.fn(), undefined, undefined, undefined, undefined, undefined, undefined, authorize,
      );
      const v = await startVod();
      played(v);
      v.dispatchEvent(new Event('error'));
      player.suspend();
      allowed = false;
      player.resume();
      expect(vodBack).toHaveBeenCalledOnce();
      (deferred as unknown as () => void)();
      await flush();
      current().dispatchEvent(new Event('error'));
      expect(vodBack).toHaveBeenCalledOnce();
      expect(container.querySelector('#player-osd')?.textContent).toContain(t('player.reconnecting'));
    });

    it('keeps reconnecting after the PIN when the app returns while a reload loads', async () => {
      let allowed = true;
      let deferred: (() => void) | null = null;
      const authorize = vi.fn((_item, action: () => void) => {
        if (allowed) { action(); return true; }
        deferred = action;
        return false;
      });
      player = new Player(
        container, vi.fn(), undefined, undefined, undefined, undefined, undefined, undefined, authorize,
      );
      const v = await startVod();
      played(v);
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      expect(current()).not.toBe(v);
      player.suspend();
      allowed = false;
      player.resume();
      expect(vodBack).toHaveBeenCalledOnce();
      (deferred as unknown as () => void)();
      await flush();
      current().dispatchEvent(new Event('error'));
      expect(vodBack).toHaveBeenCalledOnce();
      expect(container.querySelector('#player-osd')?.textContent).toContain(t('player.reconnecting'));
    });

    it('keeps the last played position through a reconnect from resume', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      player.suspend();
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      player.resume();
      await flush();
      const resumed = current();
      at(resumed, 0);
      resumed.dispatchEvent(new Event('loadedmetadata'));
      Object.defineProperty(resumed, 'duration', { configurable: true, value: NaN });
      resumed.currentTime = 0;
      resumed.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_MAX_DELAY_MS);
      await flush();
      const reloaded = current();
      expect(reloaded).not.toBe(resumed);
      at(reloaded, 0);
      reloaded.dispatchEvent(new Event('loadedmetadata'));
      expect(reloaded.currentTime).toBe(600);
    });

    it('treats keys as reconnecting while the reload after a backoff loads', async () => {
      const v = await startVod();
      played(v);
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      const loading = current();
      expect(loading).not.toBe(v);
      Object.defineProperty(loading, 'paused', { configurable: true, value: false });
      vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
      player.handleAction('pause');
      expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
      expect(container.querySelector('#player-osd')?.textContent).toContain(t('player.reconnecting'));
    });

    it('gives a full window to a kick soon after a seek once playback had been steady', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      const reloaded = current();
      at(reloaded, 600);
      Object.defineProperty(reloaded, 'paused', { configurable: true, value: false });
      reloaded.dispatchEvent(new Event('playing'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_STABLE_MS);
      reloaded.dispatchEvent(new Event('timeupdate'));
      vi.advanceTimersByTime(CONFIG.PLAYER.VOD_RECONNECT_WINDOW_MS);
      // A seek replays `playing`, and the server kicks the new request.
      reloaded.dispatchEvent(new Event('playing'));
      reloaded.dispatchEvent(new Event('error'));
      expect(vodBack).not.toHaveBeenCalled();
      expect(container.querySelector('#player-osd')?.textContent).toContain(t('player.reconnecting'));
    });

    it('keeps a paused movie paused until the user plays, then reconnects where it was', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      Object.defineProperty(v, 'paused', { configurable: true, value: false });
      player.handleAction('pause');
      Object.defineProperty(v, 'paused', { configurable: true, value: true });
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.VOD_RECONNECT_WINDOW_MS * 2);
      await flush();
      expect(current()).toBe(v);
      expect(vodBack).not.toHaveBeenCalled();

      player.handleAction('pause');
      expect(current()).toBe(v);
      player.handleAction('play');
      await flush();
      const reloaded = current();
      expect(reloaded).not.toBe(v);
      at(reloaded, 0);
      reloaded.dispatchEvent(new Event('loadedmetadata'));
      expect(reloaded.currentTime).toBe(600);
    });

    it('shows hidden paused info on OK before a second OK reconnects', async () => {
      const v = await startVod();
      played(v);
      Object.defineProperty(v, 'paused', { configurable: true, value: false });
      player.handleAction('pause');
      Object.defineProperty(v, 'paused', { configurable: true, value: true });
      expect(player.hideOsdForBack()).toBe(true);
      v.dispatchEvent(new Event('error'));
      player.handleAction('select');
      expect(current()).toBe(v);
      expect(player.playbackOsdVisible()).toBe(true);
      player.handleAction('select');
      await flush();
      expect(current()).not.toBe(v);
    });

    it('fails at once on a decode error, which recurs at the same spot', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      Object.defineProperty(v, 'error', { configurable: true, value: { code: 3, message: '' } });
      v.dispatchEvent(new Event('error'));
      expect(vodBack).toHaveBeenCalledOnce();
    });

    it('finishes a movie whose connection drops in its last seconds', async () => {
      const v = await startVod();
      at(v, 3600 - 5);
      played(v);
      v.dispatchEvent(new Event('error'));
      expect(vodBack).toHaveBeenCalledOnce();
      expect(showToast).not.toHaveBeenCalled();
      expect(StorageService.setCatalogMark).toHaveBeenCalledWith('acc1', 'vod', 'm1', { watched: true });
    });

    it('reconnects instead of finishing when a pending rewind leaves the credits', async () => {
      const v = await startVod();
      at(v, 3575);
      played(v);
      vi.mocked(StorageService.setResume).mockClear();
      player.handleAction('left');
      v.dispatchEvent(new Event('error'));
      expect(vodBack).not.toHaveBeenCalled();
      expect(StorageService.setResume).toHaveBeenCalledWith(
        expect.objectContaining({ position: 3565 }), expect.anything());
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      const reloaded = current();
      expect(reloaded).not.toBe(v);
      at(reloaded, 0);
      reloaded.dispatchEvent(new Event('loadedmetadata'));
      expect(reloaded.currentTime).toBe(3565);
    });

    it('keeps a pending scrub but ignores another step behind the reconnect message', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      player.handleAction('left');
      v.dispatchEvent(new Event('error'));
      player.handleAction('left');
      player.handleAction('rewind');
      vi.advanceTimersByTime(CONFIG.PLAYER.SEEK_COMMIT_DELAY);
      const target = v.currentTime;
      expect(target).toBe(590);
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      const reloaded = current();
      expect(reloaded).not.toBe(v);
      at(reloaded, 0);
      reloaded.dispatchEvent(new Event('loadedmetadata'));
      expect(reloaded.currentTime).toBe(target);
    });

    it('keeps the rewind target when a retry loses its duration before playing', async () => {
      const v = await startVod();
      played(v);
      player.handleAction('left');
      const retry = async (delay: number) => {
        const failed = current();
        failed.dispatchEvent(new Event('error'));
        vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS * delay);
        await flush();
        const reloaded = current();
        expect(reloaded).not.toBe(failed);
        at(reloaded, 0);
        reloaded.dispatchEvent(new Event('loadedmetadata'));
        return reloaded;
      };
      const first = await retry(1);
      expect(first.currentTime).toBe(590);
      Object.defineProperty(first, 'duration', { configurable: true, value: NaN });
      first.currentTime = 0;
      const second = await retry(2);
      expect(second.currentTime).toBe(590);
      second.currentTime = 595;
      played(second);
      expect((await retry(4)).currentTime).toBe(595);
    });

    it('restores a pending scrub when the failed element loses its duration', async () => {
      const v = await startVod();
      played(v);
      player.handleAction('left');
      Object.defineProperty(v, 'duration', { configurable: true, value: NaN });
      v.currentTime = 0;
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      const reloaded = current();
      expect(reloaded).not.toBe(v);
      at(reloaded, 0);
      reloaded.dispatchEvent(new Event('loadedmetadata'));
      expect(reloaded.currentTime).toBe(590);
    });

    it('keeps showing Reconnecting when OK is pressed during the wait', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      v.dispatchEvent(new Event('error'));
      vi.mocked(HTMLMediaElement.prototype.play).mockClear();
      player.handleAction('select');
      expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
      expect(container.querySelector('#player-osd')?.textContent).toContain(t('player.reconnecting'));
    });

    it('leaves the live stall watchdog off when a VOD recovers during its wait', async () => {
      const v = await startVod();
      played(v);
      v.dispatchEvent(new Event('error'));
      const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Web0S; Linux) Chrome/53');
      const watchdog = (player as unknown as { stallWatchdog: { resume(): void } }).stallWatchdog;
      const resume = vi.spyOn(watchdog, 'resume');
      try {
        v.dispatchEvent(new Event('playing'));
      } finally {
        ua.mockRestore();
      }
      expect(resume).not.toHaveBeenCalled();
    });

    const osdCallbacks = () =>
      (player as unknown as { osd: { callbacks: { onPauseToggle(): void } } }).osd.callbacks;

    it('reconnects a paused movie from the on-screen Play button', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      Object.defineProperty(v, 'paused', { configurable: true, value: false });
      player.handleAction('pause');
      Object.defineProperty(v, 'paused', { configurable: true, value: true });
      v.dispatchEvent(new Event('error'));
      osdCallbacks().onPauseToggle();
      await flush();
      expect(current()).not.toBe(v);
    });

    it('ignores the on-screen Pause button while it waits to reconnect', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      Object.defineProperty(v, 'paused', { configurable: true, value: false });
      v.dispatchEvent(new Event('error'));
      vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
      osdCallbacks().onPauseToggle();
      expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
      expect(container.querySelector('#player-osd')?.textContent).toContain(t('player.reconnecting'));
    });

    it('lets a quality pick replace the pending retry and keep reconnecting', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      player.handleAction('left');
      v.dispatchEvent(new Event('error'));
      player.setQualityOverride({ height: 720, bandwidth: 3000000 });
      await flush();
      const picked = current();
      expect(picked).not.toBe(v);
      at(picked, 0);
      picked.dispatchEvent(new Event('loadedmetadata'));
      expect(picked.currentTime).toBe(590);
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      expect(current()).toBe(picked);
      picked.dispatchEvent(new Event('error'));
      expect(vodBack).not.toHaveBeenCalled();
      expect(container.querySelector('#player-osd')?.textContent).toContain(t('player.reconnecting'));
    });

    it('lets Pause work again after a quality pick ends a paused wait', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      Object.defineProperty(v, 'paused', { configurable: true, value: false });
      player.handleAction('pause');
      Object.defineProperty(v, 'paused', { configurable: true, value: true });
      v.dispatchEvent(new Event('error'));
      player.setQualityOverride({ height: 720, bandwidth: 3000000 });
      await flush();
      const picked = current();
      Object.defineProperty(picked, 'paused', { configurable: true, value: false });
      picked.dispatchEvent(new Event('playing'));
      vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
      player.handleAction('pause');
      expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    });

    it('does not count a reconnect stuck buffering as steady playback', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      let el = current();
      // Each reconnect plays a moment, buffers, and fails later than 10 s.
      for (let i = 0; i < 40 && !vodBack.mock.calls.length; i++) {
        el.dispatchEvent(new Event('playing'));
        el.dispatchEvent(new Event('waiting'));
        vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_STABLE_MS);
        el.dispatchEvent(new Event('error'));
        vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_MAX_DELAY_MS);
        await flush();
        el = current();
      }
      expect(vodBack).toHaveBeenCalledOnce();
    });

    it('keeps a paused movie in its credits paused instead of finishing it', async () => {
      const v = await startVod();
      at(v, 3600 - 20);
      played(v);
      Object.defineProperty(v, 'paused', { configurable: true, value: false });
      player.handleAction('pause');
      Object.defineProperty(v, 'paused', { configurable: true, value: true });
      v.dispatchEvent(new Event('error'));
      expect(vodBack).not.toHaveBeenCalled();
      expect(StorageService.setCatalogMark).not.toHaveBeenCalledWith('acc1', 'vod', 'm1', { watched: true });
      expect(player.isVod()).toBe(true);
    });

    it('keeps Reconnecting on screen through a backoff longer than the OSD timeout', async () => {
      const v = await startVod();
      at(v, 600);
      played(v);
      const playingEl = () => {
        Object.defineProperty(current(), 'paused', { configurable: true, value: false });
        return current();
      };
      for (let i = 0; i < 3; i++) {
        playingEl().dispatchEvent(new Event('error'));
        vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS * 2 ** i);
        await flush();
      }
      playingEl().dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(StorageService.getPlayerOsdTimeoutMs() + 1);
      const osd = container.querySelector('#player-osd')!;
      expect(osd.classList.contains('hidden')).toBe(false);
      expect(osd.textContent).toContain(t('player.reconnecting'));
    });

    it('logs the recovery once the reconnected movie plays', async () => {
      const logs: string[] = [];
      const capture = (...args: unknown[]) => { logs.push(args.join(' ')); };
      vi.spyOn(console, 'log').mockImplementation(capture);
      vi.spyOn(console, 'info').mockImplementation(capture);
      const v = await startVod();
      at(v, 600);
      played(v);
      expect(logs.join('\n')).not.toContain('event=playback.vod.reconnect.recovered');
      v.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
      await flush();
      const reloaded = current();
      reloaded.dispatchEvent(new Event('playing'));
      reloaded.dispatchEvent(new Event('playing'));
      const recovered = logs.filter(line => line.includes('event=playback.vod.reconnect.recovered'));
      expect(recovered).toHaveLength(1);
      expect(recovered[0]).toContain('attempts=1');
    });

    it('drops a paused wait to reconnect when CH+ moves to the next episode', async () => {
      HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
      HTMLMediaElement.prototype.pause = vi.fn();
      HTMLMediaElement.prototype.load = vi.fn();
      vodBack.mockClear();
      const v = document.createElement('video');
      container.appendChild(v);
      player.init(v);
      const episode = (n: number) => ({
        kind: 'episode' as const, accountId: 'acc1', itemId: `e${String(n)}`, title: 'Show',
        poster: '', url: `http://host/e${String(n)}.mp4`, subtitles: [],
      });
      player.playVod({ ...episode(1), resumeSecs: 0, episodeQueue: [episode(2)], onBack: vodBack });
      await flush();
      at(v, 600);
      played(v);
      Object.defineProperty(v, 'paused', { configurable: true, value: false });
      player.handleAction('pause');
      Object.defineProperty(v, 'paused', { configurable: true, value: true });
      v.dispatchEvent(new Event('error'));

      player.handleAction('channel_up');
      const skipped = current();
      player.handleAction('play');
      expect(current()).toBe(skipped);
    });
  });

  it('retries repeated code 4 kicks indefinitely under Unlimited with backoff and resets after 10s', async () => {
    playlistMock.channels = [{}, {}];
    vi.mocked(StorageService.getLiveReconnectAttempts)
      .mockReturnValueOnce(CONFIG.PLAYER.LIVE_RECONNECT_UNLIMITED);
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    video = document.createElement('video');
    container.appendChild(video);
    player.init(video);
    player.play(0);
    await flush();

    // Channel plays first, then gets repeatedly kicked with code 4 (HTTP 403/458).
    video.dispatchEvent(new Event('playing'));
    const expectedDelays = [2000, 4000, 8000, 15000, 15000];
    let current = video;
    for (const delay of expectedDelays) {
      Object.defineProperty(current, 'error', { configurable: true, value: { code: 4, message: '' } });
      current.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(delay - 1);
      expect(container.querySelector('video')).toBe(current);
      vi.advanceTimersByTime(1);
      const next = container.querySelector('video')!;
      expect(next).not.toBe(current);
      current = next;
    }
    expect(healthMock.recordPlaybackFailure).not.toHaveBeenCalled();

    // After 10s of continuous playback, a subsequent code 4 kick starts back at 2s.
    Object.defineProperty(current, 'paused', { configurable: true, value: false });
    Object.defineProperty(current, 'currentTime', { configurable: true, value: 1 });
    current.dispatchEvent(new Event('playing'));
    current.dispatchEvent(new Event('timeupdate'));
    for (let s = 2; s <= 11; s++) {
      vi.advanceTimersByTime(1000);
      Object.defineProperty(current, 'currentTime', { configurable: true, value: s });
      current.dispatchEvent(new Event('timeupdate'));
    }
    Object.defineProperty(current, 'error', { configurable: true, value: { code: 4, message: '' } });
    current.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(1999);
    expect(container.querySelector('video')).toBe(current);
    vi.advanceTimersByTime(1);
    expect(container.querySelector('video')).not.toBe(current);
    expect(healthMock.recordPlaybackFailure).not.toHaveBeenCalled();
  });

  it('cancels a pending reconnect if the original live stream resumes', async () => {
    player.play(0);
    await flush();
    video.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(1000);
    video.dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(3000);
    expect(container.querySelector('video')).toBeNull();
    expect(healthMock.recordPlaybackFailure).not.toHaveBeenCalled();
    expect(container.querySelector('#player-osd')?.textContent).not.toContain('Reconnecting');
  });

  it('honors a disabled retry limit and skips reconnect for unsupported sources', async () => {
    playlistMock.channels = [{}, {}];
    vi.mocked(StorageService.getLiveReconnectAttempts).mockReturnValueOnce(0);
    player.play(0);
    await flush();
    video.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(2000);
    expect(healthMock.recordPlaybackFailure).toHaveBeenCalledWith(CHANNEL, 'playback_error');
    expect(container.querySelector('video')).toBeNull();

    player.play(0);
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 4, message: '' } });
    healthMock.recordPlaybackFailure.mockClear();
    video.dispatchEvent(new Event('error'));
    expect(healthMock.recordPlaybackFailure).toHaveBeenCalledOnce();
  });

  it('stays on a failed live channel and retries it on OK', async () => {
    playlistMock.channels = [{}, {}];
    vi.mocked(StorageService.getLiveReconnectAttempts).mockReturnValueOnce(0);
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    video = document.createElement('video');
    container.appendChild(video);
    player.init(video);
    player.play(0);
    await flush();
    const src = video.src;
    playlistMock.getByIndex.mockClear();

    video.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(2000);
    const osd = container.querySelector('#player-osd') as HTMLElement;
    expect(playlistMock.getByIndex).not.toHaveBeenCalled();
    expect(video.getAttribute('src')).toBeNull();
    expect(player.getLivePlaybackSnapshot()?.status).toBe('error');
    vi.advanceTimersByTime(CONFIG.PLAYER.DEFAULT_PLAYER_OSD_TIMEOUT_MS * 2);
    expect(osd.style.display).not.toBe('none');
    expect(osd.textContent).toContain(t('player.streamError'));

    player.handleAction('select');
    await flush();
    expect(video.src).toBe(src);
    expect(osd.textContent).not.toContain(t('player.streamError'));
    expect(player.getLivePlaybackSnapshot()?.status).toBe('loading');
  });

  describe('after a live channel fails', () => {
    let src = '';
    beforeEach(async () => {
      playlistMock.channels = [{}, {}];
      vi.mocked(StorageService.getLiveReconnectAttempts).mockReturnValueOnce(0);
      HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
      HTMLMediaElement.prototype.pause = vi.fn();
      HTMLMediaElement.prototype.load = vi.fn();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      video = document.createElement('video');
      container.appendChild(video);
      player.init(video);
      player.play(0);
      await flush();
      src = video.src;
      video.dispatchEvent(new Event('playing'));
      await flush();
      video.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(2000);
      expect(player.getLivePlaybackSnapshot()?.status).toBe('error');
    });

    it('names the failed channel above the error', () => {
      const osd = container.querySelector('#player-osd')!;
      expect(osd.querySelector('.osd-channel-name')?.textContent).toBe(CHANNEL.name);
      expect(osd.querySelector('.osd-message')?.textContent).toBe(t('player.streamError'));
    });

    it('disables live resync until the failed channel is retried', async () => {
      expect(player.canResyncLive()).toBe(false);
      const load = vi.spyOn(player['pipeline'], 'load');
      player.resyncAV();
      expect(load).not.toHaveBeenCalled();
      expect(player.getLivePlaybackSnapshot()?.status).toBe('error');
      player.handleAction('select');
      await flush();
      video.dispatchEvent(new Event('playing'));
      expect(player.canResyncLive()).toBe(true);
    });

    it('records the channel healthy again when a retry plays', async () => {
      expect(healthMock.recordPlaybackSuccess).toHaveBeenCalledTimes(1);
      player.handleAction('select');
      await flush();
      video.dispatchEvent(new Event('playing'));
      expect(healthMock.recordPlaybackSuccess).toHaveBeenCalledTimes(2);
    });

    it('retries on Play', async () => {
      player.handleAction('play');
      await flush();
      expect(video.src).toBe(src);
      expect(player.getLivePlaybackSnapshot()?.status).toBe('loading');
    });

    it('retries, not reloads under the error, on a quality pick', async () => {
      player.setQualityOverride({ height: 720, bandwidth: 1 });
      await flush();
      expect(video.src).toBe(src);
      expect(container.querySelector('#player-osd')!.textContent).not.toContain(t('player.streamError'));
      expect(player.getLivePlaybackSnapshot()?.status).toBe('loading');
    });
  });

  it('names the channel while it reconnects', async () => {
    player.play(0);
    await flush();
    video.dispatchEvent(new Event('error'));

    const osd = container.querySelector('#player-osd')!;
    expect(osd.querySelector('.osd-message')?.textContent).toBe(t('player.reconnecting'));
    expect(osd.querySelector('.osd-channel-name')?.textContent).toBe(CHANNEL.name);
  });

  it('asks for the parental PIN again before retrying a failed channel', async () => {
    let deferred: (() => void) | null = null;
    const authorize = vi.fn<NonNullable<ConstructorParameters<typeof Player>[7]>>((_channel, action, _preview, ask) => {
      if (!ask) { action(); return true; }
      deferred = action;
      return false;
    });
    player = new Player(
      container, vi.fn(), undefined, undefined, undefined, undefined, undefined, authorize,
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(StorageService.getLiveReconnectAttempts).mockReturnValueOnce(0);
    player.init(video);
    player.play(0);
    await flush();
    video.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(2000);

    player.handleAction('select');
    expect(authorize).toHaveBeenLastCalledWith(CHANNEL, expect.any(Function), false, true);
    expect(player.getLivePlaybackSnapshot()?.status).toBe('error');
    (deferred as unknown as () => void)();
    expect(player.getLivePlaybackSnapshot()?.status).toBe('loading');
  });

  it('says HTTP headers are off when a channel that needed them fails', async () => {
    playlistMock.channels = [{}, {}];
    player.play(0);
    await flush();
    const pipeline = (player as unknown as { pipeline: { headersTurnedOff(): boolean } }).pipeline;
    vi.spyOn(pipeline, 'headersTurnedOff').mockReturnValue(true);
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 4, message: '' } });

    video.dispatchEvent(new Event('error'));

    expect(container.querySelector('#player-osd')?.textContent)
      .toContain(t('player.streamErrorHeadersOff'));
  });

  it('cancels a pending reconnect when the user changes channel or stops', async () => {
    playlistMock.channels = [{}, {}];
    player.play(0);
    await flush();
    video.dispatchEvent(new Event('error'));
    player.play(1);
    playlistMock.getByIndex.mockClear();
    vi.advanceTimersByTime(3000);
    expect(playlistMock.getByIndex).not.toHaveBeenCalled();

    video.dispatchEvent(new Event('error'));
    player.stop();
    vi.advanceTimersByTime(3000);
    expect(healthMock.recordPlaybackFailure).not.toHaveBeenCalled();
  });

  it('starts the OSD hide timer when startup playback begins', async () => {
    video.pause();
    player.showOSD();
    vi.advanceTimersByTime(CONFIG.PLAYER.DEFAULT_PLAYER_OSD_TIMEOUT_MS);
    expect((container.querySelector('#player-osd') as HTMLElement).style.display).not.toBe('none');

    await video.play();
    video.dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(CONFIG.PLAYER.DEFAULT_PLAYER_OSD_TIMEOUT_MS);

    expect((container.querySelector('#player-osd') as HTMLElement).style.display).toBe('none');
  });

  it('refreshes health UI only when passive success updates a tracked channel', async () => {
    healthMock.recordPlaybackSuccess.mockResolvedValueOnce(false);
    player.play(0);
    video.dispatchEvent(new Event('playing'));
    await flush();
    expect(onHealthChanged).not.toHaveBeenCalled();

    healthMock.recordPlaybackSuccess.mockResolvedValueOnce(true);
    player.play(0);
    video.dispatchEvent(new Event('playing'));
    await flush();
    expect(onHealthChanged).toHaveBeenCalledOnce();
  });
});

function guide(programme: { start: Date; stop: Date }): void {
  const entry = { ...programme, title: 'Programme 1', description: '', category: '', icon: '' };
  vi.mocked(EpgService.findChannelId).mockReturnValue('c1');
  vi.mocked(EpgService.getNowPlaying).mockReturnValue(entry);
  onTestFinished(() => {
    vi.mocked(EpgService.findChannelId).mockReturnValue(null);
    vi.mocked(EpgService.getNowPlaying).mockReturnValue(null);
  });
}

describe('Player Luna suspend and resume', () => {
  type LunaPipeline = { isLunaActive(): boolean; lunaClock(): (() => number) | null };

  function startOnLuna(duration: number, at: number) {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.load = vi.fn();
    const v = document.createElement('video');
    let paused = false;
    Object.defineProperties(v, {
      duration: { value: duration, configurable: true },
      paused: { get: () => paused, configurable: true },
      pause: { value: () => { paused = true; }, configurable: true },
    });
    container.appendChild(v);
    player.init(v);
    player.play(0);
    const pipeline = (player as unknown as { pipeline: LunaPipeline }).pipeline;
    const active = vi.spyOn(pipeline, 'isLunaActive').mockReturnValue(true);
    vi.spyOn(pipeline, 'lunaClock').mockReturnValue(() => at);
    return { unload: () => active.mockReturnValue(false) };
  }

  // The element the resumed load plays on, with a working clock.
  function reloaded(duration: number) {
    const fresh = player.getVideoElement()!;
    let time = 0;
    const pause = vi.fn();
    Object.defineProperties(fresh, {
      duration: { value: duration, configurable: true },
      currentTime: { get: () => time, set: (t: number) => { time = t; }, configurable: true },
      pause: { value: pause, configurable: true },
    });
    return { fresh, pause, time: () => time };
  }

  const events = (spy: { mock: { calls: unknown[][] } }, name: string) => spy.mock.calls
    .map(args => args.join(' ')).filter(text => text.includes(`event=${name} `));

  it('reloads a paused finite stream at its position and pauses it again', () => {
    const luna = startOnLuna(60, 11.1);
    (player as unknown as { pauseToggle(): void }).pauseToggle();
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});

    player.suspend();
    luna.unload();
    player.resume();
    const { fresh, pause, time } = reloaded(60);
    fresh.dispatchEvent(new Event('loadedmetadata'));
    expect(time()).toBe(11.1);
    expect(pause).not.toHaveBeenCalled();
    fresh.dispatchEvent(new Event('playing'));

    expect(pause).toHaveBeenCalledOnce();
    expect((player as unknown as { userPaused: boolean }).userPaused).toBe(true);
    expect(events(info, 'playback.luna.suspend')).toEqual([
      expect.stringContaining('kind=finite atS=10 paused=1'),
    ]);
    expect(events(info, 'playback.luna.resume')).toEqual([
      expect.stringContaining('atS=10 paused=1'),
    ]);
    fresh.dispatchEvent(new Event('playing'));
    expect(pause).toHaveBeenCalledOnce();
  });

  it('keeps counting a paused live stream as behind once a resume pauses it again', () => {
    const now = Date.now();
    guide({ start: new Date(now - 600_000), stop: new Date(now + 600_000) });
    const luna = startOnLuna(Infinity, 30);
    player.handleAction('pause');
    player.suspend();
    luna.unload();
    player.resume();
    const { fresh, pause } = reloaded(Infinity);
    fresh.dispatchEvent(new Event('playing'));
    expect(pause).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-golive]')?.textContent).toBe(t('player.goLive'));
    vi.advanceTimersByTime(2000);
    expect(container.querySelector('.osd-dvr-offset')?.textContent).toBe('-0:02');
  });

  function startProxied(duration: number, at: number) {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.load = vi.fn();
    const v = document.createElement('video');
    let paused = false;
    Object.defineProperties(v, {
      duration: { value: duration, configurable: true },
      currentTime: { get: () => at, set: () => {}, configurable: true },
      paused: { get: () => paused, configurable: true },
    });
    container.appendChild(v);
    player.init(v);
    const pipeline = (player as unknown as { pipeline: { isProxied(): boolean } }).pipeline;
    vi.spyOn(pipeline, 'isProxied').mockReturnValue(true);
    player.play(0);
    v.dispatchEvent(new Event('playing'));
    return Object.assign(v, { systemPause: () => { paused = true; } });
  }

  type ProxyCallbacks = { pipeline: { callbacks: { onProxyExpired(): void } }; pendingSeekTarget: number | null };

  it('releases a proxied stream the TV paused before hiding the app, and resumes it where it was', () => {
    const v = startProxied(60, 11.1);
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    v.systemPause();

    player.suspend();
    expect(player.getVideoElement()).not.toBe(v);
    player.resume();
    const { fresh, pause, time } = reloaded(60);
    fresh.dispatchEvent(new Event('loadedmetadata'));
    fresh.dispatchEvent(new Event('playing'));

    expect(time()).toBe(11.1);
    expect(pause).not.toHaveBeenCalled();
    expect(events(info, 'playback.luna.suspend')).toEqual([
      expect.stringContaining('kind=finite atS=10 paused=0'),
    ]);
  });

  it('reopens a session the service expired under a played stream, at its pending seek', () => {
    const v = startProxied(60, 11.1);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const internals = player as unknown as ProxyCallbacks;
    internals.pendingSeekTarget = 30;

    internals.pipeline.callbacks.onProxyExpired();
    const { fresh, time } = reloaded(60);
    fresh.dispatchEvent(new Event('loadedmetadata'));

    expect(fresh).not.toBe(v);
    expect(time()).toBe(30);
  });

  it('reopens an expired proxy session for a finite stream where it was', () => {
    const v = startProxied(60, 11.1);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    v.dispatchEvent(new Event('error'));
    const { fresh, time } = reloaded(60);
    fresh.dispatchEvent(new Event('loadedmetadata'));

    expect(fresh).not.toBe(v);
    expect(time()).toBe(11.1);
  });

  it('resumes a proxied finite stream hidden while it played where it was', () => {
    startProxied(60, 11.1);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    player.suspend();
    player.resume();
    const { fresh, time } = reloaded(60);
    fresh.dispatchEvent(new Event('loadedmetadata'));

    expect(time()).toBe(11.1);
  });

  it('reloads a playing live stream at its edge and keeps it playing', () => {
    const luna = startOnLuna(Infinity, 30);
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});

    player.suspend();
    luna.unload();
    player.resume();
    const { fresh, pause, time } = reloaded(Infinity);
    fresh.dispatchEvent(new Event('loadedmetadata'));
    fresh.dispatchEvent(new Event('playing'));

    expect(time()).toBe(0);
    expect(pause).not.toHaveBeenCalled();
    expect(events(info, 'playback.luna.suspend')).toEqual([
      expect.stringContaining('kind=live atS=0 paused=0'),
    ]);
  });
});

describe('Player Recently Watched recording', () => {
  const touchLive = () => vi.mocked(StorageService.touchRecentlyWatchedLive);

  beforeEach(() => {
    touchLive().mockClear();
  });

  it('records live playback after five continuous seconds', () => {
    player.play(0);
    video.dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(CONFIG.RECENTLY_WATCHED.LIVE_CONFIRM_MS - 1);
    expect(touchLive()).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(touchLive()).toHaveBeenCalledWith(channelKey(CHANNEL));
  });

  it('does not record Catch-up playback as live', () => {
    player.play(0, CATCHUP);
    video.dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(CONFIG.RECENTLY_WATCHED.LIVE_CONFIRM_MS);
    expect(touchLive()).not.toHaveBeenCalled();
  });

  it('cancels a pending live record when playback buffers', () => {
    player.play(0);
    video.dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(2000);
    video.dispatchEvent(new Event('waiting'));
    vi.advanceTimersByTime(CONFIG.RECENTLY_WATCHED.LIVE_CONFIRM_MS);
    expect(touchLive()).not.toHaveBeenCalled();
  });

  it('keeps the pending live record through a spurious stalled event', () => {
    player.play(0);
    video.dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(2000);
    video.dispatchEvent(new Event('stalled'));
    vi.advanceTimersByTime(CONFIG.RECENTLY_WATCHED.LIVE_CONFIRM_MS - 2000);

    expect(touchLive()).toHaveBeenCalledWith(channelKey(CHANNEL));
  });

  it('remembers the live channel on before a switch, however briefly it played', () => {
    playlistMock.getByIndex.mockImplementation((index: number) => (index === 1 ? CHANNEL_NO_CATCHUP : CHANNEL));
    player.play(0);
    expect(player.previousLiveChannelKey()).toBeNull();
    player.play(1);
    expect(touchLive()).not.toHaveBeenCalled();
    expect(player.previousLiveChannelKey()).toBe(channelKey(CHANNEL));
    // Catch-up between two live channels leaves the first as the one to go back to.
    player.play(0);
    player.play(0, CATCHUP);
    player.play(1);
    expect(player.previousLiveChannelKey()).toBe(channelKey(CHANNEL));
    // The same channel again is no switch.
    player.play(1);
    expect(player.previousLiveChannelKey()).toBe(channelKey(CHANNEL));
    // Away from live, going back means the last live channel.
    player.play(0, CATCHUP);
    expect(player.previousLiveChannelKey()).toBe(channelKey(CHANNEL_NO_CATCHUP as never));
  });

  it('cancels the abandoned playback generation', () => {
    player.play(0);
    video.dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(2000);

    player.play(1);
    vi.advanceTimersByTime(CONFIG.RECENTLY_WATCHED.LIVE_CONFIRM_MS);
    expect(touchLive()).not.toHaveBeenCalled();
  });

  it('deduplicates repeated playing events in one playback generation', () => {
    player.play(0);
    video.dispatchEvent(new Event('playing'));
    video.dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(CONFIG.RECENTLY_WATCHED.LIVE_CONFIRM_MS);
    video.dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(CONFIG.RECENTLY_WATCHED.LIVE_CONFIRM_MS);
    expect(touchLive()).toHaveBeenCalledTimes(1);
  });
});

describe('Player aspect ratio', () => {
  afterEach(() => {
    vi.mocked(StorageService.getAspectRatio).mockImplementation(() => 'auto');
    vi.mocked(StorageService.setAspectRatio).mockReset();
  });

  it('remembers the choice per channel and restores it on tune-in', () => {
    const saved: Record<string, string> = {};
    vi.mocked(StorageService.setAspectRatio).mockImplementation((key, mode) => { saved[key] = mode; });
    vi.mocked(StorageService.getAspectRatio).mockImplementation(key => (saved[key] ?? 'auto') as 'auto');
    const changed = vi.fn();
    player.onAspectRatioChange(changed);
    playlistMock.getByIndex.mockImplementation((i: number) => (i === 1 ? CHANNEL_NO_CATCHUP : CHANNEL));

    player.play(0);
    player.setAspectRatio('zoom');
    expect(saved[channelKey(CHANNEL)]).toBe('zoom');
    expect(changed).toHaveBeenCalledTimes(1);

    player.play(1);
    expect(player.getAspectRatio()).toBe('auto');
    player.play(0);
    expect(player.getAspectRatio()).toBe('zoom');
    expect(changed).toHaveBeenCalledTimes(3);
  });
});

describe('Player native subtitle retry', () => {
  it('re-applies only the native subtitle compositor once playback starts', () => {
    const apply = vi.fn();
    const internals = player as unknown as {
      tracks: { reapplyNativeSubtitleCompositor: () => void };
    };
    internals.tracks.reapplyNativeSubtitleCompositor = apply;

    video.dispatchEvent(new Event('playing'));

    expect(apply).toHaveBeenCalledOnce();
  });
});

describe('Player native playback-rate retry', () => {
  it('re-applies the selected speed as the native pipeline becomes playable', () => {
    const reapply = vi.fn();
    const internals = player as unknown as {
      playbackRate: { reapply: () => void };
    };
    internals.playbackRate.reapply = reapply;

    video.dispatchEvent(new Event('canplay'));
    video.dispatchEvent(new Event('playing'));

    expect(reapply).toHaveBeenCalledTimes(2);
  });
});

describe('Player start over', () => {
  // An hour-long program on air for ten minutes.
  const PROG_START = 1_999_980; // on the minute
  const NOW = PROG_START + 600;
  const PROGRAMME = {
    start: new Date(PROG_START * 1000), stop: new Date((PROG_START + 3600) * 1000),
    title: 'Prog', description: '', category: '', icon: '',
  };
  const ON_AIR = { start: PROG_START, end: PROG_START + 3600, title: 'Prog', description: '', icon: '' };
  const params = (url: string) => {
    const q = new URL(url).searchParams;
    return { start: Number(q.get('start')), end: Number(q.get('end')) };
  };
  const loads = () => vi.spyOn((player as unknown as {
    pipeline: { load(url: string, extras: unknown, opts?: unknown): void };
  }).pipeline, 'load');
  const keepElement = () => vi.spyOn(
    player as unknown as { recreateVideoEl(): void }, 'recreateVideoEl',
  ).mockImplementation(() => {});
  const airing = () => {
    vi.mocked(EpgService.findChannelId).mockReturnValue('c1');
    vi.mocked(EpgService.getNowPlaying).mockReturnValue(PROGRAMME);
  };

  beforeEach(() => {
    vi.setSystemTime(new Date(NOW * 1000));
    onTestFinished(() => {
      vi.mocked(EpgService.findChannelId).mockReturnValue(null);
      vi.mocked(EpgService.getNowPlaying).mockReturnValue(null);
    });
  });

  describe('a catch-up of the program on air', () => {
    it('asks for the program up to now, and for the rest once that part ends', async () => {
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      expect(params(video.src)).toEqual({ start: PROG_START, end: NOW });
      const load = loads();
      video.currentTime = 500;
      vi.setSystemTime(new Date((NOW + 300) * 1000));
      video.dispatchEvent(new Event('ended'));
      expect(params(load.mock.calls[0][0])).toEqual({ start: PROG_START + 500, end: NOW + 300 });
    });

    it('plays live once it catches up with now, leaving nothing to resume', async () => {
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      const load = loads();
      vi.mocked(StorageService.setCatchupProgress).mockClear();
      video.currentTime = 590;
      video.dispatchEvent(new Event('ended'));
      expect(load.mock.calls[0][0]).toBe('http://host/play/c1');
      expect(StorageService.setCatchupProgress).not.toHaveBeenCalled();
      expect(StorageService.clearCatchupProgress).toHaveBeenCalledWith(channelKey(CHANNEL as never),
        expect.objectContaining({ start: PROG_START * 1000, title: ON_AIR.title }));
    });

    it('leaves a movie played next to run on its own duration', async () => {
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      player.playVod({
        url: 'http://host/movie/u/p/10.ts', title: 'Movie One', poster: '', accountId: 'x1', itemId: '10',
        kind: 'vod', resumeSecs: 0, subtitles: [], onBack: vi.fn(),
      });
      await flush();
      Object.defineProperty(video, 'duration', { configurable: true, value: 100 });
      video.currentTime = 10;
      const internals = player as unknown as { playbackPosition(): number; playbackDuration(): number };
      expect(internals.playbackDuration()).toBe(100);
      expect(internals.playbackPosition()).toBe(10);
    });

    it('keeps where it was when LIVE leaves it', async () => {
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      video.currentTime = 300;
      player.handleAction('fast_forward');
      expect(StorageService.setCatchupProgress).toHaveBeenLastCalledWith(
        expect.objectContaining({ position: 300, completed: false }), 7);
    });

    it('plays live, not an error, when the archive fails the program on air', async () => {
      vi.mocked(showToast).mockClear();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      const load = loads();
      video.dispatchEvent(new Event('error'));
      expect(load.mock.calls[0][0]).toBe('http://host/play/c1');
      expect(container.textContent).not.toContain(t('player.streamError'));
      expect(showToast).toHaveBeenCalledWith(t('epg.catchupUnavailable'));
      expect(warn.mock.calls.map(call => call.join(' '))).toEqual(expect.arrayContaining([
        expect.stringContaining('event=catchup.onair.live reason=playback_error played=false'),
      ]));
    });

    it('plays live, not an error, when the stall watchdog gives up on it', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      video.currentTime = 20;
      const load = loads();
      (player as unknown as { failLive(reason: string): void }).failLive('stall_exhausted');
      expect(load.mock.calls[0][0]).toBe('http://host/play/c1');
      expect(container.textContent).not.toContain(t('player.streamError'));
    });

    it('goes live for a seek closer to now than an archive lags, in its DVR window when it holds it', async () => {
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      const load = loads();
      expect(player.seekFromPhone(580)).toBe(true);
      expect(load.mock.calls.map(call => call[0])).toEqual(['http://host/play/c1']);
      (player as unknown as { liveDvr: LiveDvrClock }).liveDvr.rememberWindow(channelKey(CHANNEL as never), 600);
      player.play(0, ON_AIR);
      await flush();
      expect(player.seekFromPhone(580)).toBe(true);
      expect((player as unknown as { pendingLiveBehind: { behind: number } }).pendingLiveBehind.behind).toBe(20);
    });

    it('carries on in the live DVR window once it comes within it', async () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      keepElement();
      (player as unknown as { liveDvr: LiveDvrClock }).liveDvr.rememberWindow(channelKey(CHANNEL as never), 600);
      player.play(0, { ...ON_AIR, resumeSecs: 400 });
      await flush();
      const load = loads();
      video.currentTime = 150; // 50 s behind now, inside a 600 s window
      video.dispatchEvent(new Event('ended'));
      expect(load.mock.calls.map(call => call[0])).toEqual(['http://host/play/c1']);
      expect(StorageService.clearCatchupProgress).toHaveBeenCalled();
      // The live stream's window shows: it seeks back to where the program was.
      Object.assign(video, { duration: Infinity, seekable: { length: 1, start: () => 0, end: () => 600 } });
      video.dispatchEvent(new Event('timeupdate'));
      expect(video.currentTime).toBe(550);
      expect(info.mock.calls.map(call => call.join(' '))).toEqual(expect.arrayContaining([
        expect.stringContaining('event=catchup.onair.live reason=dvr behind=50'),
      ]));
      info.mockRestore();
    });

    it('asks again where a paused one failed, and goes live only the second time', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      video.currentTime = 200;
      video.dispatchEvent(new Event('timeupdate'));
      player.showOSD();
      player.handleAction('pause');
      const load = loads();
      const fail = (player as unknown as { failLive(reason: string): void });
      fail.failLive('playback_error');
      expect(params(load.mock.calls[0][0])).toEqual({ start: PROG_START + 200, end: NOW });
      fail.failLive('playback_error');
      expect(load.mock.calls[1][0]).toBe('http://host/play/c1');
    });

    it('counts an Xtream part as played only past its remainder seek', async () => {
      vi.mocked(showToast).mockClear();
      keepElement();
      playlistMock.getByIndex.mockReturnValue(XTREAM_CHANNEL);
      player.play(0, { ...ON_AIR, resumeSecs: 90 });
      await flush();
      video.dispatchEvent(new Event('loadedmetadata')); // the remainder seek, nothing played
      expect(video.currentTime).toBe(30);
      video.dispatchEvent(new Event('timeupdate'));
      video.dispatchEvent(new Event('ended'));
      expect(showToast).toHaveBeenCalledWith(t('epg.catchupUnavailable'));
    });

    it('suspends an Xtream part at its target, not its minute', async () => {
      keepElement();
      playlistMock.getByIndex.mockReturnValue(XTREAM_CHANNEL);
      player.play(0, { ...ON_AIR, resumeSecs: 90 });
      await flush();
      (player as unknown as { suspendCurrentChannel(): void }).suspendCurrentChannel();
      expect((player as unknown as { catchupSuspendPos: number }).catchupSuspendPos).toBe(90);
    });

    it('plays live when a part plays nothing, rather than asking for it again', async () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => {});
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      const load = loads();
      video.dispatchEvent(new Event('ended'));
      expect(load.mock.calls.map(call => call[0])).toEqual(['http://host/play/c1']);
      expect(info.mock.calls.map(call => call.join(' '))).toEqual(expect.arrayContaining([
        expect.stringContaining('event=catchup.onair.live reason=empty behind=600'),
      ]));
      info.mockRestore();
    });

    it('seeks up to now, where it goes live, as LIVE and Fast-forward do', async () => {
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      player.showOSD();
      expect(container.querySelector('[data-golive]')).not.toBeNull();
      expect(player.seekState()).toMatchObject({ start: 0, end: 600 });
      const load = loads();
      expect(player.seekFromPhone(300)).toBe(true);
      expect(params(load.mock.calls[0][0])).toEqual({ start: PROG_START + 300, end: NOW });
      expect(player.seekFromPhone(595)).toBe(true);
      expect(load.mock.calls[1][0]).toBe('http://host/play/c1');
      player.play(0, ON_AIR);
      await flush();
      load.mockClear();
      player.handleAction('fast_forward');
      expect(load.mock.calls[0][0]).toBe('http://host/play/c1');
    });

    it('steps back with Rewind, and forward with Fast-forward only to correct it', async () => {
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      const load = loads();
      video.currentTime = 300;
      player.handleAction('rewind');
      player.handleAction('rewind');
      player.handleAction('fast_forward');
      commitSeek();
      expect(params(load.mock.calls[0][0])).toEqual({ start: PROG_START + 290, end: NOW });
      player.handleAction('fast_forward');
      expect(load.mock.calls[1][0]).toBe('http://host/play/c1');
    });

    it('asks a Flussonic HLS archive with a token for the program up to now, part by part', async () => {
      // A playlist header's flussonic catch-up on index.m3u8?token=… URLs.
      const flussonic = { ...CHANNEL, url: 'https://host/c1/index.m3u8?token=t1', catchup: 'flussonic', catchupSource: '' };
      playlistMock.getByIndex.mockReturnValue(flussonic);
      keepElement();
      const load = loads();
      player.play(0, ON_AIR);
      await flush();
      expect(load.mock.calls[0][0]).toBe(`https://host/c1/index-${PROG_START}-600.m3u8?token=t1`);
      expect(player.seekFromPhone(300)).toBe(true);
      expect(load.mock.calls[1][0]).toBe(`https://host/c1/index-${PROG_START + 300}-300.m3u8?token=t1`);
      // That part played to its end, while the program aired on.
      video.currentTime = 300;
      vi.setSystemTime(new Date((NOW + 120) * 1000));
      video.dispatchEvent(new Event('ended'));
      expect(load.mock.calls[2][0]).toBe(`https://host/c1/index-${PROG_START + 600}-120.m3u8?token=t1`);
    });

    it('starts an Xtream part on the minute and seeks the rest of the way', async () => {
      keepElement();
      playlistMock.getByIndex.mockReturnValue(XTREAM_CHANNEL);
      player.play(0, ON_AIR);
      await flush();
      const load = loads();
      expect(player.seekFromPhone(90)).toBe(true);
      // Nine minutes from a minute in, up to now.
      expect(load.mock.calls[0][0]).toMatch(/\/timeshift\/u1\/p1\/9\/[\d:-]+\/42\.ts$/);
      // Before its remainder seek lands, it is where it was sent, not on the minute.
      expect(player.seekState()).toMatchObject({ position: 90 });
      video.dispatchEvent(new Event('loadedmetadata'));
      expect(video.currentTime).toBe(30);
      expect(player.seekState()).toMatchObject({ position: 90 });
    });

    it('reapplies an unlanded Xtream remainder on the next endpoint', async () => {
      keepElement();
      playlistMock.getByIndex.mockReturnValue(XTREAM_CHANNEL);
      player.play(0, { ...ON_AIR, resumeSecs: 90 });
      await flush();
      video.dispatchEvent(new Event('loadedmetadata'));
      expect(video.currentTime).toBe(30);
      video.currentTime = 0;
      const first = video.src;
      video.dispatchEvent(new Event('error'));
      await flush();
      expect(video.src).not.toBe(first);
      video.dispatchEvent(new Event('loadedmetadata'));
      expect(video.currentTime).toBe(30);
      expect(player.seekState()).toMatchObject({ position: 90 });
    });

    it.each(['commit', 'preview', 'cancel', 'startup', 'media'])('handles a scrub during catch-up backoff: %s', async action => {
      const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Web0S; Linux/SmartTV) Chrome/53.0');
      onTestFinished(() => ua.mockRestore());
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      video.dispatchEvent(new Event('playing'));
      video.currentTime = 60;
      Object.assign(video, { readyState: 2, seeking: false });
      const poll = CONFIG.PLAYER.STALL_POLL_MS;
      const freeze = poll * CONFIG.PLAYER.STALL_FREEZE_TICKS;
      vi.advanceTimersByTime(freeze + poll);
      expect(player['stallWatchdog'].currentReloadCount()).toBe(1);
      video.currentTime = 0;
      player['onStartupFailure']('unsupported', { readyState: 0, networkState: 3 }, 500);
      const load = loads();
      vi.advanceTimersByTime(2 * CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS - 1);
      player.showOSD();
      press('right', 1);
      if (action === 'commit') player.commitScrub();
      vi.advanceTimersByTime(1);
      if (action === 'cancel') {
        expect(player.cancelScrub()).toBe(true);
        commitSeek();
        expect(player['stallWatchdog'].currentReloadCount()).toBe(2);
        return;
      }
      commitSeek();
      expect(load).toHaveBeenCalledOnce();
      expect(params(load.mock.calls[0][0]).start).toBe(PROG_START + 70);
      expect(player['stallWatchdog'].currentReloadCount()).toBe(1);
      if (action === 'startup' || action === 'media') {
        if (action === 'startup') {
          player['onStartupFailure']('unsupported', { readyState: 0, networkState: 3 }, 500);
        } else {
          Object.assign(video, { error: { code: 4 } });
          video.dispatchEvent(new Event('error'));
        }
        vi.advanceTimersByTime(2 * CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS);
        expect(player['stallWatchdog'].currentReloadCount()).toBe(2);
        expect(params(load.mock.calls[1][0]).start).toBe(PROG_START + 70);
        return;
      }
      vi.advanceTimersByTime(freeze + poll);
      expect(player['stallWatchdog'].currentReloadCount()).toBe(2);
    });

    it.each(['stop', 'suspend'])('keeps Xtream progress past the remainder without a finite duration on %s', async action => {
      keepElement();
      playlistMock.getByIndex.mockReturnValue(XTREAM_CHANNEL);
      Object.defineProperty(video, 'duration', { configurable: true, value: Infinity });
      player.enterLivePreview();
      player.play(0, { ...ON_AIR, resumeSecs: 90 });
      await flush();
      video.dispatchEvent(new Event('loadedmetadata'));
      // The stream starts at 60s, so the first 30s still precede the resume point.
      video.currentTime = 20;
      video.dispatchEvent(new Event('timeupdate'));
      expect(player.getLivePlaybackSnapshot()?.catchup?.position).toBe(90);
      video.currentTime = 80;
      video.dispatchEvent(new Event('timeupdate'));
      const position = player.getLivePlaybackSnapshot()?.catchup?.position;
      vi.mocked(StorageService.setCatchupProgress).mockClear();
      if (action === 'stop') player.stop();
      else {
        player.suspend();
        video.currentTime = 0;
        player.resume();
        await flush();
        expect(player.getLivePlaybackSnapshot()?.catchup?.position).toBe(140);
      }
      expect(StorageService.setCatchupProgress).toHaveBeenLastCalledWith(
        expect.objectContaining({ position: 140 }), XTREAM_CHANNEL.catchupDays);
      expect(position).toBe(140);
    });

    it.each(['stop', 'suspend'])('saves the last Xtream position on %s during a stall reload', async action => {
      keepElement();
      playlistMock.getByIndex.mockReturnValue(XTREAM_CHANNEL);
      Object.defineProperty(video, 'duration', { configurable: true, value: Infinity });
      player.enterLivePreview();
      player.play(0, ON_AIR);
      await flush();
      video.dispatchEvent(new Event('loadedmetadata'));
      video.currentTime = 140;
      video.dispatchEvent(new Event('timeupdate'));
      vi.mocked(StorageService.setCatchupProgress).mockClear();
      player['reloadCurrentStream']();
      await flush();
      // The new part starts at 120s, still short of the position before the stall.
      video.currentTime = 5;
      video.dispatchEvent(new Event('loadedmetadata'));
      video.dispatchEvent(new Event('timeupdate'));
      if (action === 'stop') player.stop();
      else {
        player.suspend();
        video.currentTime = 0;
        player.resume();
        await flush();
        expect(player.getLivePlaybackSnapshot()?.catchup?.position).toBe(140);
      }
      expect(StorageService.setCatchupProgress).toHaveBeenLastCalledWith(
        expect.objectContaining({ position: 140 }), XTREAM_CHANNEL.catchupDays);
    });

    it('steps from the program target while an Xtream remainder seek is pending', async () => {
      keepElement();
      playlistMock.getByIndex.mockReturnValue(XTREAM_CHANNEL);
      player.play(0, { ...ON_AIR, resumeSecs: 90 });
      await flush();
      video.dispatchEvent(new Event('loadedmetadata'));
      video.currentTime = 0;
      expect(player.seekState()).toMatchObject({ position: 90 });
      press('right', 1);
      commitSeek();
      expect(player.seekState()).toMatchObject({ position: 100 });
    });

    it('finishes the program when its archive ends early after it aired', async () => {
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      const load = loads();
      // The program aired meanwhile; the archive holds 40 s less than the guide says.
      vi.setSystemTime(new Date((PROG_START + 4000) * 1000));
      video.currentTime = 3000;
      video.dispatchEvent(new Event('ended'));
      expect(params(load.mock.calls[0][0])).toEqual({ start: PROG_START + 3000, end: PROG_START + 3600 });
      video.currentTime = 560;
      video.dispatchEvent(new Event('ended'));
      video.currentTime = 0;
      video.dispatchEvent(new Event('ended'));
      expect(load.mock.calls[2][0]).toBe('http://host/play/c1');
      expect(StorageService.setCatchupProgress).toHaveBeenLastCalledWith(
        expect.objectContaining({ completed: true }), 7);
    });

    it('drops LIVE once the program has aired', async () => {
      player.play(0, ON_AIR);
      await flush();
      player.showOSD();
      expect(container.querySelector('[data-golive]')).not.toBeNull();
      vi.setSystemTime(new Date((PROG_START + 3601) * 1000));
      video.dispatchEvent(new Event('timeupdate'));
      expect(container.querySelector('[data-golive]')).toBeNull();
    });

    it('plays live rather than reloading parts that grow only while they reload', async () => {
      keepElement();
      player.play(0, { ...ON_AIR, resumeSecs: 400 });
      await flush();
      const load = loads();
      // An archive a minute behind live: the part from 400 s held 140 s.
      video.currentTime = 140;
      video.dispatchEvent(new Event('ended'));
      expect(params(load.mock.calls[0][0])).toEqual({ start: PROG_START + 540, end: NOW });
      // The next part held only what the archive wrote during the reload.
      video.currentTime = 5;
      video.dispatchEvent(new Event('ended'));
      expect(load.mock.calls.map(call => call[0]).slice(1)).toEqual(['http://host/play/c1']);
    });

    it('says so when the archive has nothing of the program on air', async () => {
      vi.mocked(showToast).mockClear();
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      video.dispatchEvent(new Event('ended'));
      expect(showToast).toHaveBeenCalledWith(t('epg.catchupUnavailable'));
    });

    it('marks how much of the program has aired', async () => {
      player.play(0, ON_AIR);
      await flush();
      player.showOSD();
      const aired = container.querySelector('.osd-progress-aired') as HTMLElement;
      expect(parseFloat(aired.style.width)).toBeCloseTo(600 / 3600 * 100, 3);
      vi.setSystemTime(new Date((NOW + 360) * 1000));
      video.dispatchEvent(new Event('timeupdate'));
      expect(parseFloat(aired.style.width)).toBeCloseTo(960 / 3600 * 100, 3);
    });

    it('reads the program on air in clock time, as live does', async () => {
      player.play(0, ON_AIR);
      await flush();
      player.showOSD();
      expect(container.querySelector('.osd-time-current')?.textContent).toBe(formatTime(PROGRAMME.start));
      expect(container.querySelector('.osd-time-end')?.textContent).toBe(formatTime(PROGRAMME.stop));
      expect(container.querySelector('.osd-remaining')?.textContent)
        .toBe(t('player.remaining', { duration: formatDuration(3000_000) }));
      player['onHoverFraction'](0.25);
      expect(container.querySelector('.osd-scrub-time')?.textContent)
        .toBe(formatTime(new Date((PROG_START + 900) * 1000)));
    });

    it('keeps clock time and what follows once the program it started over ends', async () => {
      const after = { ...PROGRAMME, start: PROGRAMME.stop, stop: new Date(PROGRAMME.stop.getTime() + 3600_000), title: 'Next' };
      vi.mocked(EpgService.getUpcoming).mockReturnValue([after]);
      onTestFinished(() => { vi.mocked(EpgService.getUpcoming).mockReturnValue([]); });
      airing();
      player.play(0, ON_AIR);
      await flush();
      player.showOSD();
      vi.setSystemTime(new Date((PROG_START + 3600 + 60) * 1000));
      video.dispatchEvent(new Event('timeupdate'));
      player.showOSD();
      expect(container.querySelector('.osd-now-label')?.textContent).toBe(t('player.timeshift'));
      expect(container.querySelector('.osd-time-end')?.textContent).toBe(formatTime(PROGRAMME.stop));
      expect(container.querySelector('.osd-next-title')?.textContent).toContain('Next');
    });

    it('keeps clock time when it resumes after the program it started over ended', async () => {
      airing();
      keepElement();
      player.play(0, ON_AIR);
      await flush();
      player.suspend();
      vi.setSystemTime(new Date((PROG_START + 3600 + 60) * 1000));
      player.resume();
      await flush();
      player.showOSD();
      expect(container.querySelector('.osd-time-end')?.textContent).toBe(formatTime(PROGRAMME.stop));
    });

    it('a program that aired offers no LIVE', async () => {
      player.play(0, { ...ON_AIR, start: PROG_START - 3600, end: PROG_START });
      await flush();
      player.showOSD();
      expect(container.querySelector('.osd-now-label')?.textContent).toBe(t('common.catchup'));
      expect(container.querySelector('[data-golive]')).toBeNull();
      expect(container.querySelector('.osd-progress-aired')).toBeNull();
    });
  });

  describe('from live without a DVR window', () => {
    beforeEach(() => {
      video = fakeVideo(Infinity);
      player.init(video);
      airing();
    });

    it('plays the archive from where the pointer clicks the program bar', async () => {
      keepElement();
      player.play(0);
      await flush();
      const seekbar = container.querySelector('[data-seekbar]') as HTMLElement;
      seekbar.getBoundingClientRect = () => ({ left: 0, right: 1000, width: 1000, top: 0, bottom: 36 }) as DOMRect;
      const load = loads();
      // Past now on the bar stays live.
      expect(player['osd'].seekAtPointer(500, 18)).toBe(true);
      expect(load).not.toHaveBeenCalled();
      expect(player['osd'].seekAtPointer(100, 18)).toBe(true); // a tenth of the hour
      expect(params(load.mock.calls[0][0])).toEqual({ start: PROG_START + 360, end: NOW });
      expect(player.getCurrentCatchupStart()).toBe(PROG_START * 1000);
      expect(container.querySelector('.osd-now-label')?.textContent).toBe(t('player.timeshift'));
    });

    it('offers rewind into the archive at live and previews the first playable offset', async () => {
      keepElement();
      player.play(0);
      await flush();
      const back = container.querySelector<HTMLButtonElement>('[data-step="-1"]')!;
      const forward = container.querySelector<HTMLButtonElement>('[data-step="1"]')!;
      expect(back.disabled).toBe(false);
      expect(forward.disabled).toBe(true);
      back.getBoundingClientRect = () => new DOMRect(800, 980, 72, 64);
      const load = loads();
      back.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 836, clientY: 1012 }));
      expect(container.querySelector('.osd-scrub-delta')?.textContent).toBe('-0:30');
      expect(forward.disabled).toBe(false);
      expect(player.commitScrub()).toBe(true);
      expect(params(load.mock.calls[0][0])).toEqual({ start: NOW - CONFIG.PLAYER.START_OVER_LIVE_GAP, end: NOW });
    });

    it('keeps LIVE as the target when an archive step is reversed and the commit runs late', async () => {
      keepElement();
      player.play(0);
      await flush();
      const load = loads();
      player['scrubBy'](-1);
      player['scrubBy'](1);
      expect(container.querySelector('.osd-scrub-time')?.textContent).toBe(t('common.live'));
      vi.setSystemTime(new Date(NOW * 1000 + 1500));
      video.dispatchEvent(new Event('timeupdate'));
      expect(container.querySelector('.osd-scrub-time')?.textContent).toBe(t('common.live'));
      expect(player.commitScrub()).toBe(true);
      expect(load).not.toHaveBeenCalled();
      expect(player.getCurrentCatchupStart()).toBeNull();
      expect(container.querySelector('[data-scrub]')).toBeNull();
    });

    it('allows a live rewind via the program archive while the OSD is open', async () => {
      keepElement();
      player.play(0);
      await flush();
      const load = loads();
      player.handleAction('left');
      expect(player.commitScrub()).toBe(true);
      expect(params(load.mock.calls[0][0])).toEqual({ start: NOW - CONFIG.PLAYER.START_OVER_LIVE_GAP, end: NOW });
    });

    it('Rewind and the phone start the program over from its start', async () => {
      keepElement();
      player.play(0);
      await flush();
      player.hideOSD();
      expect(player.seekState()).toEqual({ position: 600, start: 0, end: 600, live: true, atLive: true });
      const load = loads();
      player.handleAction('rewind');
      expect(params(load.mock.calls[0][0])).toEqual({ start: PROG_START, end: NOW });
      player.play(0);
      await flush();
      load.mockClear();
      expect(player.seekFromPhone(0)).toBe(true);
      expect(params(load.mock.calls[0][0])).toEqual({ start: PROG_START, end: NOW });
    });

    it('keeps what follows on the OSD once the program starts over', async () => {
      const after = { ...PROGRAMME, start: PROGRAMME.stop, stop: new Date(PROGRAMME.stop.getTime() + 3600_000), title: 'Next' };
      vi.mocked(EpgService.getUpcoming).mockReturnValue([after]);
      onTestFinished(() => { vi.mocked(EpgService.getUpcoming).mockReturnValue([]); });
      keepElement();
      player.play(0);
      await flush();
      expect(container.querySelector('.osd-next-title')?.textContent).toContain('Next');
      player.handleAction('rewind');
      expect(player.getCurrentCatchupStart()).toBe(PROG_START * 1000);
      expect(container.querySelector('.osd-next-title')?.textContent).toContain('Next');
    });

    it('tells the phone a paused live stream is behind, and a seek forward takes it live', async () => {
      keepElement();
      player.play(0);
      await flush();
      player.handleAction('pause');
      vi.setSystemTime(new Date((NOW + 60) * 1000));
      player.handleAction('play');
      const state = player.seekState() as { end: number; atLive: boolean; position: number };
      expect(state.atLive).toBe(false);
      expect(state.position).toBeCloseTo(state.end - 60, 0);
      const load = loads();
      expect(player.seekFromPhone(state.end)).toBe(true);
      expect(load.mock.calls.map(call => call[0])).toEqual(['http://host/play/c1']);
    });

    it('keeps the bar on the program a seek starts over after a pause past its end', async () => {
      const next = { ...PROGRAMME, start: PROGRAMME.stop, stop: new Date(PROGRAMME.stop.getTime() + 3600_000), title: 'Next' };
      const at = (ms: number) => ms < PROGRAMME.stop.getTime() ? PROGRAMME : next;
      vi.mocked(EpgService.getNowPlaying).mockImplementation(() => at(Date.now()));
      vi.mocked(EpgService.getProgrammeAt).mockImplementation((_, ms) => at(ms));
      onTestFinished(() => { vi.mocked(EpgService.getProgrammeAt).mockReturnValue(null); });
      vi.setSystemTime(new Date((PROG_START + 3300) * 1000)); // five minutes before it ends
      keepElement();
      player.play(0);
      await flush();
      player.handleAction('pause');
      vi.setSystemTime(new Date((PROG_START + 3900) * 1000)); // ten minutes on: Next aired five
      player.handleAction('play');
      expect(container.querySelector('.osd-programme-title-text')?.textContent).toBe('Next');
      expect((player.seekState() as { position: number }).position).toBe(0);
    });

    it('names the live edge LIVE when the pointer reaches it on the program bar', async () => {
      player.play(0);
      await flush();
      player['onHoverFraction'](0.9); // past now, which plays live
      expect(container.querySelector('.osd-scrub-time')?.textContent).toBe(t('common.live'));
    });

    it('leaves Left to the channel list where the archive cannot start the program over', async () => {
      playlistMock.getByIndex.mockReturnValue({ ...CHANNEL, catchupSource: 'http://host/catchup/c1' });
      player.play(0);
      await flush();
      expect(player.canSeek()).toBe(false);
      expect(player.seekState()).toBeNull();
    });
  });

  it('offers no start over without a DVR window until the program aired the gap', async () => {
    vi.setSystemTime(new Date((PROG_START + 20) * 1000));
    video = fakeVideo(Infinity);
    player.init(video);
    airing();
    player.play(0);
    await flush();
    expect(player.seekState()).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[data-step="-1"]')!.disabled).toBe(true);
    vi.setSystemTime(new Date((PROG_START + 60) * 1000));
    video.dispatchEvent(new Event('timeupdate'));
    expect(container.querySelector<HTMLButtonElement>('[data-step="-1"]')!.disabled).toBe(false);
  });

  it.each([false, true])('LIVE cancels a pending archive rewind before it commits (paused: %s)', async paused => {
    const { video: live } = fakeLiveVideo(0, 8, 5);
    player.init(live);
    airing();
    keepElement();
    player.play(0);
    await flush();
    if (paused) {
      player.handleAction('pause');
      vi.setSystemTime(new Date((NOW + 60) * 1000));
    }
    const load = loads();
    player['scrubBy'](-1);
    expect(container.querySelector('[data-scrub]')).not.toBeNull();
    const button = container.querySelector<HTMLButtonElement>('[data-golive]')!;
    button.getBoundingClientRect = () => new DOMRect(80, 980, 160, 64);
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 1000 }));
    expect(container.querySelector('[data-scrub]')).toBeNull();
    commitSeek();
    expect(load).not.toHaveBeenCalled();
    expect(player.getCurrentCatchupStart()).toBeNull();
    expect(live.paused).toBe(false);
  });

  it('starts the archive at the previewed instant while the DVR edge holds still', async () => {
    const { video: live } = fakeLiveVideo(0, 360, 5);
    player.init(live);
    airing();
    keepElement();
    player.play(0);
    await flush();
    const load = loads();
    vi.setSystemTime(new Date((NOW + 8) * 1000));
    player.handleAction('left');
    const preview = player['osdSnapshot']().scrub?.clock;
    expect(preview?.getTime()).toBe((NOW - 365) * 1000);
    player.commitScrub();
    expect(params(load.mock.calls[0][0]).start * 1000).toBe(preview?.getTime());
  });

  it('maps a pending archive rewind to the same instant in a newly available DVR window', async () => {
    const { video: live, setWindow } = fakeLiveVideo(0, 5, 5);
    player.init(live);
    airing();
    player.play(0);
    await flush();
    player['scrubBy'](-1);
    vi.setSystemTime(new Date((NOW + 1) * 1000));
    setWindow(0, 360);
    live.currentTime = 360;
    live.dispatchEvent(new Event('timeupdate'));
    expect(container.querySelector('.osd-scrub-delta')?.textContent).toBe('-0:31');
    player.commitScrub();
    expect(live.currentTime).toBe(329);
  });

  it('maps a pending DVR rewind to the same instant in the archive when the window disappears', async () => {
    const { video: live, setWindow } = fakeLiveVideo(0, 360, 330);
    player.init(live);
    airing();
    keepElement();
    player.play(0);
    await flush();
    const load = loads();
    player.handleAction('left');
    setWindow(355, 360);
    player.commitScrub();
    expect(params(load.mock.calls[0][0])).toEqual({ start: NOW - 40, end: NOW });
  });

  it('cancels a DVR target before the archived program when the window disappears', async () => {
    const { video: live, setWindow } = fakeLiveVideo(0, 900, 250);
    player.init(live);
    airing();
    keepElement();
    player.play(0);
    await flush();
    const load = loads();
    player.handleAction('left');
    setWindow(895, 900);
    commitSeek();
    expect(load).not.toHaveBeenCalled();
    expect(container.querySelector('[data-scrub]')).toBeNull();
  });

  it('counts a DVR window about as long as the program aired as holding its start', async () => {
    // A live edge lags now: 590 s of window holds a program 600 s on air.
    const { video: live } = fakeLiveVideo(0, 590, 590);
    player.init(live);
    airing();
    keepElement();
    player.play(0);
    await flush();
    const load = loads();
    player.handleAction('rewind');
    expect(live.currentTime).toBe(CONFIG.PLAYER.DVR_OLDEST_PAD);
    expect(load).not.toHaveBeenCalled();
  });

  it('starts a few seconds back from live at least the gap behind now', async () => {
    video = fakeVideo(Infinity);
    player.init(video);
    airing();
    keepElement();
    player.play(0);
    await flush();
    const load = loads();
    expect(player.seekFromPhone(595)).toBe(true);
    expect(params(load.mock.calls[0][0])).toEqual({ start: NOW - CONFIG.PLAYER.START_OVER_LIVE_GAP, end: NOW });
  });

  it('loads an Xtream account\'s archive when a seek may need it, not on every tune', async () => {
    const archive = vi.spyOn(XtreamArchiveService, 'load').mockResolvedValue(null);
    const cached = vi.spyOn(XtreamArchiveService, 'getCached').mockReturnValue(undefined);
    playlistMock.getByIndex.mockReturnValue(XTREAM_CHANNEL);
    player.play(0);
    await flush();
    expect(archive).not.toHaveBeenCalled();
    player.seekState();
    expect(archive).toHaveBeenCalledWith(XTREAM_CHANNEL, 'player');
    // Loaded, until its cache expires.
    archive.mockClear();
    cached.mockReturnValue(null);
    player.handleAction('rewind');
    expect(archive).not.toHaveBeenCalled();
    // A listing that failed is not cached: asked again only after a while.
    cached.mockReturnValue(undefined);
    player.handleAction('rewind');
    expect(archive).not.toHaveBeenCalled();
    vi.advanceTimersByTime(CONFIG.PLAYER.START_OVER_ARCHIVE_RETRY);
    player.handleAction('rewind');
    expect(archive).toHaveBeenCalledTimes(1);
    archive.mockRestore();
    cached.mockRestore();
  });

  it('forgets when archives were asked for once the retry wait has passed', async () => {
    const archive = vi.spyOn(XtreamArchiveService, 'load').mockResolvedValue(null);
    const cached = vi.spyOn(XtreamArchiveService, 'getCached').mockReturnValue(undefined);
    const asked = (player as unknown as { archiveAskedAt: Map<string, number> }).archiveAskedAt;
    for (const n of [1, 2, 3]) {
      playlistMock.getByIndex.mockReturnValue({
        ...XTREAM_CHANNEL, id: `ch${n}`, url: `http://host/play/ch${n}`, catchupStreamId: `${n}`,
      });
      player.play(0);
      await flush();
      player.seekState();
      if (n < 3) vi.advanceTimersByTime(CONFIG.PLAYER.START_OVER_ARCHIVE_RETRY);
    }
    expect(archive).toHaveBeenCalledTimes(3);
    expect(asked.size).toBe(1);
    archive.mockRestore();
    cached.mockRestore();
  });

  it('keeps Rewind and the bar in a DVR window that holds the whole program', async () => {
    const { video: live } = fakeLiveVideo(0, 900, 900);
    player.init(live);
    airing();
    keepElement();
    player.play(0);
    await flush();
    const load = loads();
    player.handleAction('rewind');
    expect(live.currentTime).toBe(300); // the program began 600 s back
    expect(player.seekFromPhone(1)).toBe(true);
    expect(live.currentTime).toBe(CONFIG.PLAYER.DVR_OLDEST_PAD);
    expect(load).not.toHaveBeenCalled();
  });

  it('rewinds from before the program on to the oldest point, not forward to its start', async () => {
    const { video: live } = fakeLiveVideo(0, 900, 900);
    player.init(live);
    airing();
    keepElement();
    player.play(0);
    await flush();
    expect(player.seekFromPhone(100)).toBe(true); // the program began at 300
    player.handleAction('rewind');
    expect(live.currentTime).toBe(CONFIG.PLAYER.DVR_OLDEST_PAD);
  });

  it('reaches back past a DVR window to the start of the program', async () => {
    const { video: live } = fakeLiveVideo(0, 60, 60);
    player.init(live);
    airing();
    keepElement();
    player.play(0);
    await flush();
    expect(player.seekState()).toMatchObject({ start: 60 - 600, live: true, atLive: true });
    const load = loads();
    expect(player.seekFromPhone(30)).toBe(true);
    expect(live.currentTime).toBe(30);
    expect(load).not.toHaveBeenCalled();
    expect(player.seekFromPhone(60 - 600 + 100)).toBe(true);
    expect(params(load.mock.calls[0][0])).toEqual({ start: PROG_START + 100, end: NOW });
  });
});

describe('Player live DVR', () => {
  let live: HTMLVideoElement;
  let setWindow: (s: number, e: number) => void;
  const PAD = CONFIG.PLAYER.DVR_GO_LIVE_PAD;
  const OLDEST_PAD = CONFIG.PLAYER.DVR_OLDEST_PAD;

  beforeEach(() => {
    ({ video: live, setWindow } = fakeLiveVideo(0, 60, 60)); // 60s window, at the live edge
    player.init(live);
    player.play(0); // live, no catch-up → OSD shown
  });

  it('is seekable within the window and shows a seek bar', () => {
    expect(player.canSeek()).toBe(true);
    expect(container.querySelector('[data-seekbar]')).not.toBeNull();
  });

  it('tells the phone its window ends at the live edge, and which load it is', () => {
    player.hideOSD();
    expect(player.seekState()).toEqual({ position: 60, start: OLDEST_PAD, end: 60 - PAD, live: true, atLive: true });
    expect(player.seekFromPhone(30)).toBe(true);
    expect(live.currentTime).toBe(30);
    expect(player.seekState()).toMatchObject({ position: 30, atLive: false });
    // A seek the stream hasn't finished counts where it goes, as the LIVE badge does.
    live.currentTime = 60;
    (player as unknown as { pendingSeekTarget: number | null }).pendingSeekTarget = 30;
    expect(player.seekState()).toMatchObject({ position: 30, atLive: false });
    // Each load is its own timeline: a seek's undo from one means nothing in the next.
    const session = player.playingSummary()!.session!;
    player.play(0);
    expect(player.playingSummary()!.session).toBeGreaterThan(session);
  });

  it('resyncs live from the OSD without leaving the timeshift position', () => {
    live.currentTime = 30;
    const btn = container.querySelector<HTMLElement>('[data-resync]')!;
    expect(btn).not.toBeNull();
    btn.getBoundingClientRect = () => ({ left: 10, right: 42, width: 32, top: 0, bottom: 32 }) as DOMRect;
    container.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 26, clientY: 16 }));
    expect(live.currentTime).toBe(30 - CONFIG.PLAYER.RESYNC_SEEK_BACK);
    expect(container.textContent).toContain('Resyncing');
    live.dispatchEvent(new Event('seeked'));
    live.dispatchEvent(new Event('timeupdate'));
    expect(container.textContent).toContain('Resyncing');
    live.dispatchEvent(new Event('playing'));
    expect(container.textContent).not.toContain('Resyncing');
  });

  it('keeps a live resync within a short rolling buffer', () => {
    setWindow(52, 60);
    live.currentTime = 52.2;
    player.resyncAV();
    expect(live.currentTime).toBe(52);
  });

  it('keeps unseekable live paused instead of reloading for resync', () => {
    const plain = fakeVideo(Infinity);
    player.init(plain);
    player.play(0);
    player.handleAction('pause');
    expect(container.querySelector('[data-resync]')).toBeNull();
    expect(player.canResyncLive()).toBe(false);
    player.resyncAV();
    expect(plain.paused).toBe(true);
    expect(container.textContent).not.toContain('Resyncing');
    player.handleAction('play');
    expect(container.querySelector('[data-resync]')).not.toBeNull();
  });

  it('keeps a live resync visible until its timeout, then restores normal auto-hide', () => {
    player.resyncAV();
    vi.advanceTimersByTime(CONFIG.PLAYER.RESYNC_TIMEOUT - 1);
    expect(player['osd'].showsMessage()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(container.querySelector('[data-resync]')).not.toBeNull();
    vi.advanceTimersByTime(StorageService.getPlayerOsdTimeoutMs());
    expect(player['osd'].isVisible()).toBe(false);
  });

  it('lets a reconnect take over from a live resync before its timeout', () => {
    live.dispatchEvent(new Event('playing'));
    player.resyncAV();
    vi.advanceTimersByTime(CONFIG.PLAYER.RESYNC_TIMEOUT - 100);
    live.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(100);
    expect(container.querySelector('.osd-message')?.textContent).toBe(t('player.reconnecting'));
    expect(player.canResyncLive()).toBe(false);
  });

  it('reloads unseekable live once to resync at the live edge', () => {
    const plain = fakeVideo(Infinity);
    player.init(plain);
    player.play(0);
    const load = vi.spyOn(player['pipeline'], 'load');
    vi.spyOn(player as unknown as { recreateVideoEl(): void }, 'recreateVideoEl').mockImplementation(() => {});
    player.resyncAV();
    player.resyncAV();
    expect(load).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Resyncing');
    plain.dispatchEvent(new Event('loadedmetadata'));
    plain.dispatchEvent(new Event('resize'));
    expect(container.textContent).toContain('Resyncing');
    plain.dispatchEvent(new Event('playing'));
    expect(container.textContent).not.toContain('Resyncing');
  });

  it('Left rewinds by the step, moving the bar', () => {
    press('left', 3); // a 60s window caps each step at 10s
    commitSeek();
    expect(live.currentTime).toBe(30);
    expect((container.querySelector('.osd-progress-bar') as HTMLElement).style.width).toBe('50%');
  });

  it.each([
    { from: 200, expected: 190 },
    { from: 8, expected: 6 + OLDEST_PAD },
  ])('keeps a DVR rewind from $from on the media clock as the window slides', ({ from, expected }) => {
    setWindow(0, 360);
    live.currentTime = from;
    player.handleAction('left');
    setWindow(6, 366);
    commitSeek();
    expect(live.currentTime).toBe(expected);
  });

  it('logs where a seek landed and how far behind live', () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    press('left', 3);
    commitSeek();
    const seekbar = container.querySelector('[data-seekbar]') as HTMLElement;
    seekbar.getBoundingClientRect = () => ({ left: 0, right: 1000, width: 1000, top: 0, bottom: 36 }) as DOMRect;
    expect(player['osd'].seekAtPointer(1000, 18)).toBe(true);
    expect(info.mock.calls.map(call => call.join(' ')).filter(line => line.includes('event=seek.commit'))).toEqual([
      '[Player] Seek event=seek.commit via=timer kind=dvr from=60 to=30 behind=30',
      `[Player] Seek event=seek.commit via=pointer kind=dvr from=30 to=${60 - PAD} behind=${PAD}`,
    ]);
    info.mockRestore();
  });

  it('looks up no preview for a stale hover while the DVR window is gone', () => {
    press('left', 1); // pins the DVR preview source
    player.cancelScrub();
    const preview = player['preview'] as unknown as { thumbnailAt(t: number | null): unknown };
    const lookup = vi.spyOn(preview, 'thumbnailAt');
    (live as { duration: number }).duration = 120; // mid-reload: no window yet
    (player as unknown as { hoverFraction: number | null }).hoverFraction = 0.5;
    player['refreshProgress']();
    expect(lookup.mock.calls.filter(([t]) => t !== null)).toEqual([]);
  });

  it('builds the preview source once the DVR window is back after a reload', () => {
    const preview = player['preview'] as unknown as { start(source: unknown): void };
    const start = vi.spyOn(preview, 'start');
    // Reloaded: the window has not filled in and the pipeline reports a
    // finite duration, while the pointer still rests on the bar.
    (live as { duration: number }).duration = 120;
    (player as unknown as { hoverFraction: number | null }).hoverFraction = 0.5;
    player['refreshProgress']();
    (live as { duration: number }).duration = Infinity;
    (player as unknown as { hoverFraction: number | null }).hoverFraction = null;
    press('left', 1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][0]).toMatchObject({ live: true });
  });

  it('Right at the live edge stays put instead of stepping back to end - pad', () => {
    player.handleAction('right');
    expect(container.querySelector('.osd-scrub')).toBeNull();
    commitSeek();
    expect(live.currentTime).toBe(60);
  });

  it('lays the bar on the program at the playhead, and seeks on its timeline', () => {
    const now = Date.UTC(2026, 0, 1, 12);
    vi.setSystemTime(now);
    const earlier = { start: new Date(now - 1800_000), stop: new Date(now - 600_000), title: 'Programme 1', description: '', category: '', icon: '' };
    const onAir = { start: new Date(now - 600_000), stop: new Date(now + 1800_000), title: 'Programme 2', description: '', category: '', icon: '' };
    vi.mocked(EpgService.findChannelId).mockReturnValue('c1');
    vi.mocked(EpgService.getNowPlaying).mockReturnValue(onAir);
    vi.mocked(EpgService.getProgrammeAt).mockImplementation((_, at) => at < onAir.start.getTime() ? earlier : onAir);
    onTestFinished(() => {
      vi.mocked(EpgService.findChannelId).mockReturnValue(null);
      vi.mocked(EpgService.getNowPlaying).mockReturnValue(null);
      vi.mocked(EpgService.getProgrammeAt).mockReturnValue(null);
    });
    const { video: hour } = fakeLiveVideo(0, 3600, 3600);
    player.init(hour);
    player.play(0);
    // 15 minutes behind live is 11:45, 3/4 into the program that ended at 11:50.
    expect(player.seekFromPhone(2700)).toBe(true);
    const osd = container.querySelector('#player-osd') as HTMLElement;
    expect(osd.querySelector('.osd-programme-title-text')?.textContent).toBe('Programme 1');
    expect(osd.querySelector('.osd-remaining')).toBeNull();
    expect((osd.querySelector('.osd-progress-bar') as HTMLElement).style.width).toBe('75%');
    const seekbar = osd.querySelector('[data-seekbar]') as HTMLElement;
    seekbar.getBoundingClientRect = () => ({ left: 0, right: 1000, width: 1000, top: 0, bottom: 36 }) as DOMRect;
    expect(player['osd'].seekAtPointer(250, 18)).toBe(true); // a quarter of the 20-minute program
    expect(hour.currentTime).toBe(1800 + 300);
  });

  it('looks for NEXT from the DVR playhead in a guide gap, not from live', () => {
    const now = Date.UTC(2026, 0, 1, 12, 30);
    vi.setSystemTime(now);
    const next = { start: new Date(now - 1200_000), stop: new Date(now + 1800_000),
      title: 'Programme 1', description: '', category: '', icon: '' };
    guide(next);
    vi.mocked(EpgService.getUpcoming).mockImplementation((_, _count, after) =>
      after !== undefined && after < next.start.getTime() ? [next] : []);
    onTestFinished(() => { vi.mocked(EpgService.getUpcoming).mockReturnValue([]); });
    const { video: hour } = fakeLiveVideo(0, 3600, 3600);
    player.init(hour);
    player.play(0);
    expect(player.seekFromPhone(2100)).toBe(true);
    expect(container.querySelector('.osd-programme-title')).toBeNull();
    expect(container.querySelector('.osd-next-title')?.textContent).toContain(next.title);
    expect(container.querySelector('.osd-next-time')?.textContent).toBe(formatTime(next.start));
  });

  it('points a hover before the window\'s oldest point at that point, where a click lands', () => {
    const now = Date.UTC(2026, 0, 1, 12);
    vi.setSystemTime(now);
    // An hour-long program 40 minutes in, with a 10-minute window.
    guide({ start: new Date(now - 2400_000), stop: new Date(now + 1200_000) });
    playlistMock.getByIndex.mockReturnValue(CHANNEL_NO_CATCHUP); // no archive to start over from
    const { video: tenMinutes } = fakeLiveVideo(0, 600, 600);
    player.init(tenMinutes);
    player.play(0);
    player['onHoverFraction'](0.2);
    const marker = container.querySelector('[data-scrub]') as HTMLElement;
    expect(parseFloat(marker.style.left)).toBeCloseTo((1800 + OLDEST_PAD) / 36, 3);
  });

  it('keeps the playhead\'s clock while the window\'s live edge holds still', () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 45);
    vi.setSystemTime(now);
    guide({ start: new Date(now - 1800_000), stop: new Date(now + 1800_000) });
    const { video: tenMinutes } = fakeLiveVideo(0, 600, 600);
    player.init(tenMinutes);
    player.play(0);
    const clock = () => container.querySelector('.osd-dvr-behind')?.textContent;
    expect(clock()).toBe(formatTime(new Date(now)));
    // The playlist hasn't moved its end, nor the playhead, 30 seconds later.
    vi.setSystemTime(now + 30_000);
    player.handleAction('yellow');
    expect(clock()).toBe(formatTime(new Date(now)));
  });

  it('pauses plain live from the play/pause control on its program row', () => {
    const now = Date.UTC(2026, 0, 1, 12);
    vi.setSystemTime(now);
    guide({ start: new Date(now - 600_000), stop: new Date(now + 600_000) });
    const { video: buffer } = fakeLiveVideo(0, 8, 8); // too short to timeshift
    player.init(buffer);
    player.play(0);
    expect(container.querySelector('.osd-dvr-row')).toBeNull();
    const btn = container.querySelector('[data-playpause]') as HTMLElement;
    btn.getBoundingClientRect = () => ({ left: 10, right: 42, width: 32, top: 0, bottom: 32 }) as DOMRect;
    container.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 26, clientY: 16 }));
    expect(buffer.paused).toBe(true);
    expect(container.querySelector('[data-playpause]')?.getAttribute('aria-label')).toBe(t('player.play'));
  });

  it('greys plain live\'s LIVE once paused, and LIVE joins its newest point again', () => {
    const now = Date.UTC(2026, 0, 1, 12);
    vi.setSystemTime(now);
    guide({ start: new Date(now - 600_000), stop: new Date(now + 600_000) });
    const { video: buffer } = fakeLiveVideo(0, 8, 2); // too short to timeshift
    player.init(buffer);
    player.play(0);
    const live = () => container.querySelector('[data-golive]') as HTMLElement;
    expect(live().classList.contains('is-live')).toBe(true);
    player.handleAction('pause');
    expect(live().classList.contains('is-live')).toBe(false);
    live().getBoundingClientRect = () => ({ left: 500, right: 560, width: 60, top: 0, bottom: 32 }) as DOMRect;
    container.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 530, clientY: 16 }));
    expect(buffer.paused).toBe(false);
    expect(buffer.currentTime).toBe(8 - PAD);
    expect(live().classList.contains('is-live')).toBe(true);
  });

  const liveButton = () => container.querySelector('[data-golive]') as HTMLElement;
  const onRow = () => {
    const now = Date.UTC(2026, 0, 1, 12);
    vi.setSystemTime(now);
    guide({ start: new Date(now - 600_000), stop: new Date(now + 600_000) });
    return now;
  };

  it('turns LIVE red again once a resume jumps a rolled buffer to its edge', () => {
    const now = onRow();
    const { video: buffer, setWindow: roll } = fakeLiveVideo(0, 8, 8);
    player.init(buffer);
    player.play(0);
    player.handleAction('pause');
    vi.setSystemTime(now + 20_000);
    roll(20, 28);
    player.handleAction('play');
    expect(liveButton().classList.contains('is-live')).toBe(true);
  });

  it('turns LIVE red again once a reload plays from the live edge', () => {
    const now = onRow();
    const { video: buffer } = fakeLiveVideo(0, 8, 8);
    player.init(buffer);
    player.play(0);
    player.handleAction('pause');
    vi.setSystemTime(now + 30_000);
    player.handleAction('play');
    expect(liveButton().classList.contains('is-live')).toBe(false);
    vi.spyOn(player as unknown as { recreateVideoEl(): void }, 'recreateVideoEl').mockImplementation(() => {});
    player['reloadCurrentStream'](false);
    player.handleAction('yellow');
    expect(liveButton().classList.contains('is-live')).toBe(true);
  });

  it.each([
    ['without a buffer', () => fakeVideo(Infinity)],
    // webOS 26 reports one for a TS channel.
    ['whose buffer never ends', () => fakeLiveVideo(0, Infinity, 60).video],
  ])('reloads plain live %s to join live, as it cannot seek there', (_, make) => {
    onRow();
    const plain = make();
    player.init(plain);
    player.play(0);
    player.handleAction('pause');
    const load = vi.spyOn((player as unknown as { pipeline: { load(url: string): void } }).pipeline, 'load');
    vi.spyOn(player as unknown as { recreateVideoEl(): void }, 'recreateVideoEl').mockImplementation(() => {});
    player.handleAction('fast_forward');
    expect(load).toHaveBeenCalledTimes(1);
    expect(liveButton().classList.contains('is-live')).toBe(true);
  });

  it('resumes paused plain live on OK, rather than hide its OSD over a frozen picture', () => {
    onRow();
    const { video: buffer } = fakeLiveVideo(0, 8, 8);
    player.init(buffer);
    player.play(0);
    player.handleAction('pause');
    player.handleAction('select');
    expect(buffer.paused).toBe(false);
  });

  it('shows paused plain live at the time it plays, and how far behind', () => {
    const now = onRow();
    const { video: buffer } = fakeLiveVideo(0, 8, 8);
    player.init(buffer);
    player.play(0);
    player.handleAction('pause');
    vi.setSystemTime(now + 60_000);
    player.handleAction('yellow');
    expect(container.querySelector('.osd-time-current')?.textContent).toBe(formatTime(new Date(now)));
    expect(container.querySelector('.osd-dvr-offset')?.textContent).toBe('-1:00');
  });

  it('lets the clock follow now once a playing window\'s live edge held still too long', () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 45);
    vi.setSystemTime(now);
    guide({ start: new Date(now - 1800_000), stop: new Date(now + 1800_000) });
    const { video: tenMinutes } = fakeLiveVideo(0, 600, 600);
    player.init(tenMinutes);
    player.play(0);
    vi.setSystemTime(now + (CONFIG.PLAYER.DVR_EDGE_HOLD + 30) * 1000);
    player.handleAction('yellow');
    expect(container.querySelector('.osd-dvr-behind')?.textContent)
      .toBe(formatTime(new Date(now + (CONFIG.PLAYER.DVR_EDGE_HOLD + 30) * 1000)));
  });

  it('shows the window bar where the guide has a gap at the playhead', () => {
    const now = Date.UTC(2026, 0, 1, 12);
    vi.setSystemTime(now);
    guide({ start: new Date(now - 300_000), stop: new Date(now + 1800_000) });
    const { video: hour } = fakeLiveVideo(0, 3600, 3600);
    player.init(hour);
    player.play(0);
    expect(player.seekFromPhone(3600 - 900)).toBe(true); // 15 minutes back, before it began
    expect(container.querySelector('.osd-programme-title-text')).toBeNull();
    expect(container.querySelector('.osd-dvr-behind')?.textContent).toBe('-15:00');
  });

  it('lays the bar on the program a key scrub is headed into', () => {
    const now = Date.UTC(2026, 0, 1, 12);
    vi.setSystemTime(now);
    const earlier = { start: new Date(now - 1800_000), stop: new Date(now - 25_000), title: 'Programme 0', description: '', category: '', icon: '' };
    guide({ start: new Date(now - 25_000), stop: new Date(now + 1800_000) });
    vi.mocked(EpgService.getProgrammeAt).mockImplementation((_, at) => at < now - 25_000 ? earlier : null);
    onTestFinished(() => { vi.mocked(EpgService.getProgrammeAt).mockReturnValue(null); });
    const { video: hour } = fakeLiveVideo(0, 3600, 3600);
    player.init(hour);
    player.play(0);
    press('left', 3); // 30 seconds back, before the program on air began
    expect(container.querySelector('.osd-programme-title-text')?.textContent).toBe('Programme 0');
  });

  it('counts paused plain live\'s offset up while it waits, without a key', () => {
    onRow();
    const { video: buffer } = fakeLiveVideo(0, 8, 8);
    player.init(buffer);
    player.play(0);
    player.handleAction('pause');
    vi.advanceTimersByTime(65_000);
    expect(container.querySelector('.osd-dvr-offset')?.textContent).toBe('-1:05');
  });

  it('counts a pause shorter than the live edge\'s tolerance as live once playing', () => {
    const now = onRow();
    const { video: buffer } = fakeLiveVideo(0, 8, 8);
    player.init(buffer);
    player.play(0);
    player.handleAction('pause');
    vi.setSystemTime(now + 500);
    player.handleAction('play');
    expect(liveButton().classList.contains('is-live')).toBe(true);
  });

  it('keeps a DVR window that dips just under the floor a DVR window', () => {
    expect(container.querySelector('.osd-dvr-row')).not.toBeNull();
    setWindow(51, 60); // 9 s: under the 10 s floor, over its keep share
    player.handleAction('yellow');
    expect(container.querySelector('.osd-dvr-row')).not.toBeNull();
    setWindow(55, 60);
    player.handleAction('yellow');
    expect(container.querySelector('.osd-dvr-row')).toBeNull();
  });

  it('says Timeshift once a paused window falls behind live, without a render', () => {
    const label = () => container.querySelector('.osd-now-label')?.textContent;
    expect(label()).toBe(t('player.now'));
    player.handleAction('pause');
    setWindow(12, 72); // the window rolls on past the paused point
    vi.advanceTimersByTime(1000); // the pause tick
    expect(label()).toBe(t('player.timeshift'));
  });

  it('says Timeshift on the program bar once a seek back lands', () => {
    onRow();
    const { video: hour } = fakeLiveVideo(0, 3600, 3600);
    player.init(hour);
    player.play(0);
    expect(container.querySelector('.osd-now-label')?.textContent).toBe(t('player.now'));
    press('left', 3);
    commitSeek();
    expect(container.querySelector('.osd-now-label')?.textContent).toBe(t('player.timeshift'));
  });

  it('resumes a live buffer at its edge once a long pause let it roll past', () => {
    const { video: buffer, setWindow: roll } = fakeLiveVideo(0, 8, 8); // too short to timeshift
    player.init(buffer);
    player.play(0);
    player.handleAction('pause');
    expect(buffer.paused).toBe(true);
    roll(20, 28);
    player.handleAction('play');
    expect(buffer.currentTime).toBe(28 - PAD);
  });

  it('resumes where it paused when the buffer that rolled past never ends', () => {
    const { video: buffer, setWindow: roll } = fakeLiveVideo(0, Infinity, 8);
    player.init(buffer);
    player.play(0);
    player.handleAction('pause');
    roll(20, Infinity);
    player.handleAction('play');
    expect(buffer.paused).toBe(false);
    expect(buffer.currentTime).toBe(8);
  });

  it('rewind jumps to the oldest point, fast_forward to live', () => {
    player.handleAction('rewind');
    expect(live.currentTime).toBe(OLDEST_PAD);
    player.handleAction('fast_forward');
    expect(live.currentTime).toBe(60 - PAD);
  });

  it('pause/play and OK toggle playback', () => {
    player.handleAction('pause');
    expect(live.paused).toBe(true);
    player.handleAction('play');
    expect(live.paused).toBe(false);
    player.handleAction('select'); // OSD up + live DVR → pause
    expect(live.paused).toBe(true);
  });

  it('keeps a paused OSD current after Back hid it and OK showed it again', () => {
    remoteKeys();
    player.handleAction('pause');
    expect(player.hideOsdForBack()).toBe(true);
    vi.advanceTimersByTime(1000);
    player.handleAction('select'); // hidden OSD: OK shows it, still paused
    expect(live.paused).toBe(true);
    setWindow(0, 120); // the live edge moves on while paused
    vi.advanceTimersByTime(1000);
    expect((container.querySelector('.osd-progress-bar') as HTMLElement).style.width).toBe('50%');
  });

  it('holds the paused point until resume, then clamps into the rolled window', () => {
    player.handleAction('rewind');
    player.handleAction('pause');
    const pausedAt = live.currentTime;
    setWindow(20, 80); // window rolled forward while paused
    live.dispatchEvent(new Event('progress'));
    expect(live.currentTime).toBe(pausedAt);

    player.handleAction('play');
    expect(live.currentTime).toBe(20 + OLDEST_PAD);
  });

  it('re-enters the sliding window when a manifest refresh overtakes playback', () => {
    player.handleAction('rewind');
    expect(live.currentTime).toBe(OLDEST_PAD);

    setWindow(10, 70);
    live.dispatchEvent(new Event('progress'));

    expect(live.currentTime).toBe(10 + OLDEST_PAD);
  });

  // The OSD controls are driven from click by coordinates, like the seek bar.
  it('a pointer click on the pause control pauses playback', () => {
    const btn = container.querySelector('[data-playpause]') as HTMLElement;
    btn.getBoundingClientRect = () => ({ left: 10, right: 42, width: 32, top: 0, bottom: 32 }) as DOMRect;
    container.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 26, clientY: 16 }));
    expect(live.paused).toBe(true);
  });

  it('a pointer release on the Go-to-Live control seeks to the live edge', () => {
    player.handleAction('rewind');
    expect(live.currentTime).toBe(OLDEST_PAD);
    const btn = container.querySelector('[data-golive]') as HTMLElement;
    btn.getBoundingClientRect = () => ({ left: 500, right: 560, width: 60, top: 0, bottom: 32 }) as DOMRect;
    container.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 530, clientY: 16 }));
    expect(live.currentTime).toBe(60 - PAD);
  });

  // The element starts at media time 0, below a live window's start; that
  // is not a window that overtook playback, so tune-in lands on live.
  it.each([
    ['a 2-hour', 1000, 8200],
    ['a 5-minute', 1000, 1300],
  ])('tunes in at the live edge of %s window, not its oldest point', (_, start, end) => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { video: v2 } = fakeLiveVideo(start, end, 0);
    player.init(v2);
    player.play(0);
    v2.dispatchEvent(new Event('durationchange'));
    expect(v2.currentTime).toBe(end - PAD);
    expect(info.mock.calls.map(call => call.join(' ')).filter(line => line.includes('event=playback.dvr.start'))).toEqual([
      `[Player] Live DVR started at the live edge event=playback.dvr.start session=${player['playbackGeneration']} load=${player['pipeline'].currentLoadToken()} windowS=${end - start}`,
    ]);
    info.mockRestore();
  });

  it('paints the live edge, not the oldest point, in an OSD render before the tune-in seek', () => {
    const { video: v2 } = fakeLiveVideo(1000, 8200, 0);
    player.init(v2);
    player.play(0);
    player['refreshProgress'](); // a render that runs before durationchange's seek
    expect(container.querySelector('.osd-progress-row')?.textContent).not.toContain('-');
    const width = parseFloat((container.querySelector('.osd-progress-bar') as HTMLElement).style.width);
    expect(width).toBeGreaterThan(99);
  });

  it('leaves the library at the live edge when it positions playback itself', () => {
    const { video: v2 } = fakeLiveVideo(1000, 8200, 0);
    player.init(v2);
    player.play(0);
    v2.dispatchEvent(new Event('durationchange'));
    v2.currentTime = 8200; // the MSE library's own start seek
    v2.dispatchEvent(new Event('seeked'));
    v2.dispatchEvent(new Event('timeupdate'));
    expect(v2.currentTime).toBe(8200);
  });

  it('resumes a stream paused before its tune-in seek at the live edge', () => {
    const { video: v2 } = fakeLiveVideo(1000, 8200, 0);
    player.init(v2);
    player.play(0);
    player.handleAction('pause');
    v2.dispatchEvent(new Event('durationchange')); // paused: no clamp yet
    expect(v2.currentTime).toBe(0);
    player.handleAction('play');
    expect(v2.currentTime).toBe(8200 - PAD);
  });

  it.each([
    ['a stall reload', (p: Player) => {
      vi.spyOn(p as unknown as { recreateVideoEl(): void }, 'recreateVideoEl').mockImplementation(() => {});
      (p as unknown as { reloadCurrentStream(): void }).reloadCurrentStream();
    }],
    ['a restarted step', (p: Player) => {
      (p['pipeline'] as unknown as { callbacks: { onStepRestarted(): void } }).callbacks.onStepRestarted();
    }],
    ['a playback path change', (p: Player) => {
      (p['pipeline'] as unknown as { callbacks: { onPlaybackPathChange(): void } }).callbacks.onPlaybackPathChange();
    }],
  ])('starts again at the live edge after %s resets the clock', (_, restart) => {
    const { video: v2 } = fakeLiveVideo(1000, 8200, 0);
    player.init(v2);
    player.play(0);
    v2.dispatchEvent(new Event('durationchange'));
    v2.dispatchEvent(new Event('timeupdate')); // inside the window: start done
    restart(player);
    v2.currentTime = 0; // the reloaded element's clock
    v2.dispatchEvent(new Event('durationchange'));
    expect(v2.currentTime).toBe(8200 - PAD);
  });

  it('starts the next channel at the live edge though the last one ticked after the switch', () => {
    const { video: v2, setWindow: roll } = fakeLiveVideo(1000, 8200, 0);
    player.init(v2);
    player.play(0);
    v2.dispatchEvent(new Event('durationchange'));
    player.play(1);
    v2.dispatchEvent(new Event('timeupdate')); // the old stream, still inside its window
    v2.currentTime = 0; // the next stream's resource selection
    v2.src = 'blob:next';
    v2.dispatchEvent(new Event('loadstart'));
    roll(2000, 9200);
    v2.dispatchEvent(new Event('durationchange'));
    expect(v2.currentTime).toBe(9200 - PAD);
  });

  it('still keeps playback inside the window once it has started', () => {
    const { video: v2, setWindow: roll } = fakeLiveVideo(1000, 8200, 0);
    player.init(v2);
    player.play(0);
    v2.dispatchEvent(new Event('durationchange'));
    v2.currentTime = 1500; // watching well behind live
    v2.dispatchEvent(new Event('timeupdate'));
    roll(2000, 9200);
    v2.dispatchEvent(new Event('progress'));
    expect(v2.currentTime).toBe(2000 + OLDEST_PAD);
  });

  it('reveals the DVR bar once the window becomes available, without reopening the OSD', () => {
    // Tune in to a live stream whose seekable window is not usable yet.
    const { video: v2, setWindow } = fakeLiveVideo(0, 3, 0); // 3s < DVR_MIN_WINDOW
    player.init(v2);
    player.play(0); // OSD shown, but no DVR window yet
    expect(container.querySelector('[data-seekbar]')).toBeNull();

    // The pipeline fills the retained window; the next timeupdate must switch the
    // OSD to the DVR layout on its own (no close/reopen).
    setWindow(0, 60);
    v2.dispatchEvent(new Event('timeupdate'));

    expect(container.querySelector('[data-seekbar]')).not.toBeNull();
    expect(container.querySelector('[data-playpause]')).not.toBeNull();
  });
});

describe('Player OSD image handling', () => {
  // renderOSD re-runs on pointer move (to keep the OSD fresh); it must reuse the
  // programme <img> instead of recreating it, and drop one that failed to load so
  // a broken image can't thrash the layout.
  it('reuses the programme icon element across re-renders instead of recreating it', () => {
    player.play(0, { ...CATCHUP, icon: 'http://host/a.jpg' });
    const img1 = container.querySelector('.osd-programme-icon');
    expect(img1).not.toBeNull();
    player.showOSD(); // a re-render (e.g. pointer moved into the OSD area)
    expect(container.querySelector('.osd-programme-icon')).toBe(img1); // same node → no reload
  });

  it('drops a programme icon that failed to load and does not re-request it', () => {
    player.play(0, { ...CATCHUP, icon: 'http://host/broken.jpg' });
    const img = container.querySelector('.osd-programme-icon') as HTMLImageElement;
    expect(img).not.toBeNull();
    img.dispatchEvent(new Event('error'));
    expect(container.querySelector('.osd-programme-icon')).toBeNull(); // dropped on error
    player.showOSD(); // re-render must not bring it back
    expect(container.querySelector('.osd-programme-icon')).toBeNull();
  });

  it('retries a previously-failed icon on the next channel/programme (failure is per-visit)', () => {
    player.play(0, { ...CATCHUP, icon: 'http://host/x.jpg' });
    (container.querySelector('.osd-programme-icon') as HTMLImageElement).dispatchEvent(new Event('error'));
    expect(container.querySelector('.osd-programme-icon')).toBeNull();

    player.play(1, { ...CATCHUP, icon: 'http://host/x.jpg' }); // switch channel, same icon URL
    expect(container.querySelector('.osd-programme-icon')).not.toBeNull(); // fresh attempt
  });
});

describe('Player stall reconnect OSD', () => {
  it('clears the Reconnecting… message after the reloaded stream recovers', async () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const v = document.createElement('video');
    container.appendChild(v);
    player.init(v);

    player.play(0); // live
    await flush();

    // A real stall reloads only after the OSD has auto-hidden (osdVisible false)
    // — the case the message used to get stuck in.
    vi.advanceTimersByTime(CONFIG.PLAYER.DEFAULT_PLAYER_OSD_TIMEOUT_MS + 100);

    (player as unknown as { reloadCurrentStream(): void }).reloadCurrentStream();
    await flush();
    const osd = container.querySelector('#player-osd')!;
    expect(osd.textContent).toContain('Reconnecting');

    // Recovery (loadedmetadata) must repaint over the message, not leave it stuck.
    container.querySelector('video')!.dispatchEvent(new Event('loadedmetadata'));
    expect(osd.textContent).not.toContain('Reconnecting');
  });

  it('lets Back stop over a Reconnecting… message but hides restored playback info', async () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const v = document.createElement('video');
    container.appendChild(v);
    player.init(v);
    player.play(0); // live
    await flush();
    (player as unknown as { reloadCurrentStream(): void }).reloadCurrentStream();
    await flush();
    remoteKeys();
    expect(v.paused).toBe(true); // the mocked play() never starts it
    expect(player.hideOsdForBack()).toBe(false);
    container.querySelector('video')!.dispatchEvent(new Event('loadedmetadata'));
    expect(container.querySelector('#player-osd')!.classList.contains('hidden')).toBe(false);
    expect(player.hideOsdForBack()).toBe(true);
  });

  it('hides playback info while a stream is still starting', async () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const v = document.createElement('video');
    container.appendChild(v);
    player.init(v);
    player.play(0); // live
    await flush();
    remoteKeys();
    expect(v.paused).toBe(true); // the mocked play() never starts it
    expect(container.querySelector('#player-osd')!.classList.contains('hidden')).toBe(false);
    expect(player.hideOsdForBack()).toBe(true);
    player.playVod({
      url: 'http://host/a.mp4', title: 'Movie One', poster: '', accountId: 'x1', itemId: '10',
      kind: 'vod', resumeSecs: 0, subtitles: [], onBack: vi.fn(),
    });
    await flush();
    expect(container.querySelector('video')!.paused).toBe(true);
    expect(player.hideOsdForBack()).toBe(true);
  });
});

describe('Player VOD mode', () => {
  const req = (over = {}) => ({
    url: 'http://host:8080/movie/u/p/10.mp4', title: 'Movie One', poster: '',
    accountId: 'x1', itemId: '10', kind: 'vod' as const, resumeSecs: 0, subtitles: [], onBack: vi.fn(), ...over,
  });

  let player: Player;
  let container: HTMLElement;
  beforeEach(() => {
    document.body.innerHTML = ''; // drop the outer beforeEach's #player-osd (a duplicate id breaks scoped querySelector)
    container = document.createElement('div');
    container.innerHTML = '<div id="player-osd"></div>';
    document.body.appendChild(container);
    player = new Player(container, () => {});
  });
  afterEach(() => { container.remove(); vi.restoreAllMocks(); });

  it.each([
    ['mkv', 'mkv'], ['mp4', 'mp4'], ['m4v', 'mp4'], ['mov', 'mp4'], ['webm', 'webm'],
    ['ts', null], ['avi', null], ['flv', null], ['other', null], ['', null], ['m3u8', null], ['mpd', null],
  ] as const)('routes HTTP VOD with extension "%s" independently of inspection', async (ext, mode) => {
    const video = fakeVideo(3600);
    player.init(video);
    vi.mocked(StorageService.getVodProxy).mockReturnValueOnce(true);
    vi.mocked(probeMedia).mockClear();
    noteConnectionLimit('x1', 1);
    const url = `https://host/title${ext ? '.' + ext.toUpperCase() : ''}?q=.m3u8#part`;
    const local = `http://127.0.0.1:1/title.${ext}`;
    const open = vi.spyOn(proxy, 'openStreamProxy').mockResolvedValue({ ok: true, token: 'one', url: local });
    const observe = vi.spyOn(proxy, 'observeStreamProxy').mockReturnValue(vi.fn());
    vi.spyOn(proxy, 'closeStreamProxy').mockResolvedValue({});
    player.playVod(req({ url }));
    await flush();
    expect(open).toHaveBeenCalledWith(url, expect.anything(), undefined, {
      inspection: mode, connectionLimit: 1, adaptive: ext === 'm3u8' || ext === 'mpd',
    });
    expect(observe).toHaveBeenCalledTimes(mode ? 1 : 0);
    expect(video.src).toBe(local);
    expect(probeMedia).not.toHaveBeenCalled();
    player.stop();
  });

  it.each([0, 1, 2])('keeps the direct VOD probe policy for limit %i across reloads', async limit => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Web0S Chrome/87.0');
    noteConnectionLimit('x1', limit);
    const video = document.createElement('video');
    container.appendChild(video);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    player.init(video);
    const item = req({ url: 'http://host/a.mkv' });
    const subtitles = vi.spyOn(mkv, 'probeMkvSubtitles').mockResolvedValue({ outcome: 'none' });
    vi.mocked(probeMedia).mockClear();
    player.playVod(item);
    await flush();
    expect(subtitles).toHaveBeenCalledTimes(limit > 1 ? 1 : 0);
    expect(probeMedia).toHaveBeenCalledWith(item.url, 'x1|media_probe|vod|10', expect.stringMatching(/^session=\d+ load=\d+$/));
    noteConnectionLimit('x1', 2);
    (player as unknown as { reloadVod(v: typeof item, retry: boolean): void }).reloadVod(item, true);
    await flush();
    expect(subtitles).toHaveBeenCalledTimes(limit > 1 ? 2 : 0);
    expect(probeMedia).toHaveBeenCalledTimes(1);
    player.stop();
  });

  it.each([0, 1, 2])('only offers direct MP4 sample reads for confirmed multiple connections (limit %i)', async limit => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Web0S Chrome/87.0');
    noteConnectionLimit('x1', limit);
    vi.mocked(probeMedia).mockResolvedValueOnce({
      videoCodec: 'avc1', audioCodec: '', width: 640, height: 360, hdr: '', fps: 24,
      audioTracks: [{ language: 'qaa', isDefault: true }, { language: 'qab', isDefault: false }],
      mp4Tracks: [{
        description: { mp4Codec: 'tx3g', number: 7, name: 'Track 7', language: 'l1', isDefault: false, isForced: false },
        samples: [{ start: 0, end: 3, offset: 1000, size: 8 }],
      }],
    });
    const video = fakeVideo(3600);
    Object.defineProperty(video, 'audioTracks', { value: trackList([
      { label: '', language: '', enabled: true }, { label: '', language: '', enabled: false },
    ]) });
    player.init(video);
    player.playVod(req({ url: 'http://host/movie/1.mp4' }));
    await vi.waitFor(() => expect(container.querySelector('.osd-stream-info')?.textContent).toContain('24fps'));
    await flush();
    expect(player.getSubtitleTracks().some(track => track.label === 'Track 7')).toBe(limit > 1);
    const policy = info.mock.calls.map(args => args.join(' ')).filter(line => line.includes('event=vod.playback.policy'));
    expect(policy).toEqual([expect.stringContaining(
      `container=mp4 route=direct limit=${['unknown', 'single', 'multiple'][limit]} subtitles=${limit > 1 ? 'probe' : 'disabled'}`)]);
    expect(policy[0]).not.toContain('http');
    expect(player.getAudioTracks().map(track => track.label)).toEqual(['qaa', 'qab']);
    player.stop();
  });

  it('distinguishes an open proxy from an inspection failure and ignores stale events', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    player.init(fakeVideo(3600));
    noteConnectionLimit('x1', 1);
    vi.mocked(StorageService.getVodProxy).mockReturnValueOnce(true);
    vi.spyOn(proxy, 'openStreamProxy').mockResolvedValue({
      ok: true, token: 'private-token', url: 'http://127.0.0.1:1/private.mp4',
    });
    const observe = vi.spyOn(proxy, 'observeStreamProxy').mockReturnValue(vi.fn());
    vi.spyOn(proxy, 'closeStreamProxy').mockResolvedValue({});
    player.playVod(req({ url: 'http://host/private.mp4' }));
    await flush();
    const [, update, fail] = observe.mock.calls[0];
    update({ tracks: [] });
    update({ tracks: [] });
    fail!('luna');
    player.stop();
    fail!('http');
    const events = [...info.mock.calls, ...warn.mock.calls].map(args => args.join(' '))
      .filter(s => /event=(?:playback\.proxy\.opened|vod\.proxy\.inspection)/.test(s));
    expect(events).toEqual([
      expect.stringContaining('scope=vod inspection=mp4 adaptive=0 serial=1'),
      expect.stringContaining('container=mp4 outcome=received metadata=0 audio=0 tracks=0'),
      expect.stringContaining('container=mp4 outcome=failed reason=luna'),
    ]);
    expect(events.join(' ')).not.toContain('private');
  });

  it('suppresses both probes while opening and after fallback, and closes stale opens', async () => {
    const v = fakeVideo(3600);
    player.init(v);
    vi.mocked(StorageService.getVodProxy).mockReturnValueOnce(true).mockReturnValueOnce(true);
    vi.mocked(probeMedia).mockClear();
    const subtitles = vi.spyOn(mkv, 'probeMkvSubtitles');
    let late!: (result: proxy.StreamProxyResult) => void;
    const open = vi.spyOn(proxy, 'openStreamProxy')
      .mockImplementationOnce(() => new Promise(resolve => { late = resolve; }))
      .mockResolvedValueOnce({ ok: false, reason: 'timeout' });
    const close = vi.spyOn(proxy, 'closeStreamProxy').mockResolvedValue({});
    player.playVod(req({ url: 'https://host/a.MKV?q=.mp4#f' }));
    expect(open).toHaveBeenCalledWith('https://host/a.MKV?q=.mp4#f', expect.anything(), undefined,
      { inspection: 'mkv', connectionLimit: 0, adaptive: false });
    player.playVod(req({ url: 'http://host/b.mkv' }));
    await flush();
    late({ ok: true, token: 'old', url: 'http://127.0.0.1:1/a.mkv' });
    await flush();
    expect(close).toHaveBeenCalledWith('old');
    expect(v.src).toBe('http://host/b.mkv');
    expect(probeMedia).not.toHaveBeenCalled();
    expect(subtitles).not.toHaveBeenCalled();
    player.stop();
  });

  it('defers VOD playback until the authorizer runs the action', () => {
    let deferred: (() => void) | null = null;
    const authorize = vi.fn((_item, action: () => void) => {
      deferred = action;
      return false;
    });
    player = new Player(
      container,
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      authorize,
    );
    player.init(fakeVideo(3600));

    player.playVod(req());

    expect(player.isVod()).toBe(false);
    expect(deferred).not.toBeNull();
    (deferred as unknown as () => void)();
    expect(player.isVod()).toBe(true);
  });

  it('asks again before resuming a VOD after the app was hidden', () => {
    let allowed = true;
    let deferred: (() => void) | null = null;
    const authorize = vi.fn((_item, action: () => void) => {
      if (allowed) { action(); return true; }
      deferred = action;
      return false;
    });
    player = new Player(
      container, () => {}, undefined, undefined, undefined, undefined, undefined, undefined, authorize,
    );
    const v = fakeVideo(3600);
    player.init(v);
    const r = req();
    player.playVod(r);
    v.currentTime = 42;
    player.suspend();
    allowed = false;

    player.resume();

    expect(r.onBack).toHaveBeenCalledTimes(1);
    expect(player.isVod()).toBe(false);
    expect(authorize).toHaveBeenLastCalledWith(
      expect.objectContaining({ itemId: '10', resumeSecs: 42 }), expect.any(Function));
    (deferred as unknown as () => void)();
    expect(player.isVod()).toBe(true);
  });

  it('keeps an allowed VOD playing when the app returns', () => {
    const authorize = vi.fn((_item, action: () => void) => { action(); return true; });
    player = new Player(
      container, () => {}, undefined, undefined, undefined, undefined, undefined, undefined, authorize,
    );
    player.init(fakeVideo(3600));
    const r = req();
    player.playVod(r);

    player.resume();

    expect(r.onBack).not.toHaveBeenCalled();
    expect(player.isVod()).toBe(true);
  });

  it('seeks to the resume position once metadata is known', () => {
    const video = fakeVideo(3600);
    player.init(video);
    player.playVod(req({ resumeSecs: 900 }));
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(video.currentTime).toBe(900);
    expect(player.isVod()).toBe(true);
  });

  it('logs the native track counts once metadata is known', () => {
    const counted = fakeVideo(3600);
    const audio = (enabled: boolean) => ({ enabled, label: '', language: '', id: '', kind: 'main' });
    const sidecar = { kind: 'subtitles', label: '', language: '', mode: 'hidden' };
    Object.defineProperty(counted, 'audioTracks', { value: [audio(true), audio(false)] });
    Object.defineProperty(counted, 'textTracks', {
      value: [{ kind: 'subtitles', label: '', language: '', mode: 'disabled' }, sidecar],
    });
    vi.spyOn(VodSubtitles.prototype, 'owns').mockImplementation((track) => track === sidecar as unknown);
    const bare = fakeVideo(3600);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    player.init(counted);
    player.playVod(req());
    counted.dispatchEvent(new Event('loadedmetadata'));
    player.init(bare);
    player.playVod(req());
    bare.dispatchEvent(new Event('loadedmetadata'));

    expect(vodTrackEvents(log)).toEqual([
      expect.stringContaining('event=vod.tracks audio=2 text=1 mse=0'),
      expect.stringContaining('event=vod.tracks audio=none text=0 mse=0'),
    ]);
  });

  it('flags MSE playback in the track counts', () => {
    const video = fakeVideo(3600);
    vi.spyOn((player as unknown as { pipeline: { isMseActive(): boolean } }).pipeline, 'isMseActive')
      .mockReturnValue(true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    player.init(video);
    player.playVod(req());
    video.dispatchEvent(new Event('loadedmetadata'));

    expect(vodTrackEvents(log)).toEqual([expect.stringContaining('mse=1')]);
  });

  it('refreshes the VOD menu for late native subtitles but not the renderer', () => {
    const video = fakeVideo(3600);
    const textTracks = trackList<unknown>([]);
    Object.defineProperty(video, 'textTracks', { value: textTracks });
    player.init(video);
    player.playVod(req());
    const renderer = { kind: 'subtitles', label: '', language: '', mode: 'disabled' };
    vi.spyOn(VodSubtitles.prototype, 'owns').mockImplementation(track => track === renderer as unknown);
    const changed = vi.spyOn(player as unknown as { onPlaybackStateChanged(): void }, 'onPlaybackStateChanged');
    textTracks.add(renderer);
    expect(changed).not.toHaveBeenCalled();
    textTracks.add({ kind: 'subtitles', label: 'Track 1', language: 'l1', mode: 'disabled' });
    expect(changed).toHaveBeenCalledOnce();
  });

  it('logs the first native track added after metadata once per load', () => {
    const video = fakeVideo(3600);
    const audio = () => ({ enabled: false, label: '', language: '', id: '', kind: 'main' });
    const text = () => ({ kind: 'subtitles', label: '', language: '', mode: 'disabled' });
    const audioTracks = trackList([audio()]);
    const textTracks = trackList<unknown>([]);
    Object.defineProperty(video, 'audioTracks', { value: audioTracks });
    Object.defineProperty(video, 'textTracks', { value: textTracks });
    const sidecar = text();
    vi.spyOn(VodSubtitles.prototype, 'owns').mockImplementation((track) => track === sidecar as unknown);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    player.init(video);
    player.playVod(req());
    audioTracks.add(audio()); // before metadata: covered by the loadedmetadata event
    video.dispatchEvent(new Event('loadedmetadata'));
    textTracks.add(sidecar); // the app's own sidecar track is not a late arrival
    textTracks.add(text());
    audioTracks.add(audio());
    video.dispatchEvent(new Event('loadstart'));
    video.dispatchEvent(new Event('loadedmetadata'));
    video.dispatchEvent(new Event('loadstart')); // a new load disarms the last one's late event
    textTracks.add(text());
    video.dispatchEvent(new Event('loadedmetadata'));
    audioTracks.add(audio());

    expect(vodTrackEvents(log)).toEqual([
      expect.stringContaining('event=vod.tracks audio=2 text=0 mse=0'),
      expect.stringContaining('event=vod.tracks phase=late audio=2 text=1 mse=0'),
      expect.stringContaining('event=vod.tracks audio=3 text=1 mse=0'),
      expect.stringContaining('event=vod.tracks audio=3 text=2 mse=0'),
      expect.stringContaining('event=vod.tracks phase=late audio=4 text=2 mse=0'),
    ]);
  });

  it('leaves the HLS and DASH renderer tracks out of the track counts', () => {
    const video = fakeVideo(3600);
    const text = () => ({ kind: 'subtitles', label: '', language: '', mode: 'disabled' });
    const textTracks = trackList<unknown>([]);
    Object.defineProperty(video, 'audioTracks', { value: trackList([]) });
    Object.defineProperty(video, 'textTracks', { value: textTracks });
    const hlsTrack = text();
    const dashTrack = text();
    vi.spyOn(HlsSubtitles.prototype, 'owns').mockImplementation((track) => track === hlsTrack as unknown);
    vi.spyOn(DashSubtitles.prototype, 'owns').mockImplementation((track) => track === dashTrack as unknown);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    player.init(video);
    player.playVod(req());
    textTracks.add(hlsTrack);
    video.dispatchEvent(new Event('loadedmetadata'));
    textTracks.add(dashTrack); // a FORCED or saved subtitle the app renders itself
    textTracks.add(text());

    expect(vodTrackEvents(log)).toEqual([
      expect.stringContaining('event=vod.tracks audio=0 text=0 mse=0'),
      expect.stringContaining('event=vod.tracks phase=late audio=0 text=1 mse=0'),
    ]);
  });

  it('lets Right open the menu only over bare video', () => {
    const video = fakeVideo(3600);
    player.init(video);
    player.playVod(req());
    const internals = player as unknown as {
      osd: { hide(): void };
      tracks: { subsOverlay: { visible: boolean } | null };
    };
    expect(player.vodRightOpensMenu()).toBe(false); // the OSD shows
    internals.osd.hide();
    expect(player.vodRightOpensMenu()).toBe(true);
    internals.tracks.subsOverlay = { visible: true };
    expect(player.vodRightOpensMenu()).toBe(false);
  });

  it('keeps Right in the visible OSD even before the duration is usable', () => {
    const video = fakeVideo(NaN);
    player.init(video);
    player.playVod(req()); // the OSD shows before loadedmetadata
    expect(player.vodRightOpensMenu()).toBe(false);
    (video as { duration: number }).duration = Infinity;
    expect(player.vodRightOpensMenu()).toBe(false);
    (video as { duration: number }).duration = 3600;
    expect(player.vodRightOpensMenu()).toBe(false);
  });

  it('ignores Left on bare VOD instead of starting a seek', () => {
    const video = fakeVideo(3600);
    player.init(video);
    player.playVod(req());
    video.currentTime = 60;
    player.hideOSD();
    player.handleAction('left');
    commitSeek();
    expect(video.currentTime).toBe(60);
    expect(player['osd'].isVisible()).toBe(false);
  });

  it('is seekable while the OSD is up (finite duration)', () => {
    const video = fakeVideo(3600);
    player.init(video);
    player.playVod(req());
    expect(player.canSeek()).toBe(true); // playVod shows the OSD
  });

  it('lets Back hide the OSD unless the subtitle search or up-next owns it', () => {
    const video = fakeVideo(3600);
    player.init(video);
    player.playVod(req());
    remoteKeys();
    player.handleAction('select'); // pause
    expect(player.vodRightOpensMenu()).toBe(false);
    const internals = player as unknown as {
      tracks: { subsOverlay: { visible: boolean } | null };
      upNext: { isRunning(): boolean };
    };
    internals.tracks.subsOverlay = { visible: true };
    expect(player.hideOsdForBack()).toBe(false);
    internals.tracks.subsOverlay = null;
    const counting = vi.spyOn(internals.upNext, 'isRunning').mockReturnValue(true);
    expect(player.hideOsdForBack()).toBe(false);
    counting.mockRestore();
    expect(player.hideOsdForBack()).toBe(true);
    expect(video.paused).toBe(true);
    expect(player.vodRightOpensMenu()).toBe(true);
  });

  it('hides paused VOD info on the first Back after pointer movement', () => {
    const video = fakeVideo(3600);
    player.init(video);
    player.playVod(req());
    player.handleAction('select'); // pause
    setInputMode('pointer');
    setInputMode('keys'); // Back is the first key after the pointer
    expect(player.hideOsdForBack()).toBe(true);
    expect(video.paused).toBe(true);
    expect(player.hideOsdForBack()).toBe(false);
  });

  it('lets Back hide explicitly reopened info and the next pause after a dismissal', () => {
    const video = fakeVideo(3600);
    player.init(video);
    player.playVod(req());
    player.handleAction('pause');
    expect(player.hideOsdForBack()).toBe(true);
    player.handleAction('select');
    expect(player.hideOsdForBack()).toBe(true);
    player.handleAction('play');
    player.handleAction('pause');
    expect(player.hideOsdForBack()).toBe(true);
  });

  it('offers and applies playback speed for VOD in the desktop preview', async () => {
    const video = fakeVideo(3600);
    player.init(video);
    player.playVod(req());

    expect(player.getPlaybackRateState()).toEqual({ available: true, rate: 1 });
    await expect(player.setPlaybackRate(1.5)).resolves.toBe(true);
    expect(video.playbackRate).toBe(1.5);
    expect(player.getPlaybackRateState()).toEqual({ available: true, rate: 1.5 });
  });

  it('refreshes the player menu when the audio tracks change', () => {
    const onStateChanged = vi.fn();
    player = new Player(container, vi.fn(), undefined, undefined, undefined, onStateChanged);
    player.init(fakeVideo(3600));
    player.playVod(req());
    onStateChanged.mockClear();
    const pipeline = (player as unknown as {
      pipeline: { callbacks: { onAudioTracksUpdated(): void } };
    }).pipeline;

    pipeline.callbacks.onAudioTracksUpdated();

    expect(onStateChanged).toHaveBeenCalled();
  });

  it('does not offer playback speed while the Luna pipeline plays', () => {
    player.init(fakeVideo(3600));
    player.playVod(req());
    const pipeline = (player as unknown as { pipeline: { isLunaActive(): boolean } }).pipeline;
    vi.spyOn(pipeline, 'isLunaActive').mockReturnValue(true);
    expect(player.getPlaybackRateState().available).toBe(false);
  });

  it('logs why a playback speed change failed', async () => {
    const video = fakeVideo(3600);
    Object.defineProperty(video, 'playbackRate', { get: () => 1, set: () => {} });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    player.init(video);
    player.playVod(req());

    await expect(player.setPlaybackRate(2)).resolves.toBe(false);

    const line = warn.mock.calls
      .map(args => args.join(' '))
      .find(text => text.includes('event=playback.rate.failed'));
    expect(line).toMatch(/session=\d+ load=\d+ engine=html rate=2 stage=html attempt=0/);
    expect(line).toContain('errorText="playbackRate=1"');
    warn.mockRestore();
  });

  it('does not offer playback speed for HLS or DASH VOD', () => {
    player.init(fakeVideo(3600));
    player.playVod(req({ url: 'http://host:8080/movie/u/p/10.m3u8' }));
    expect(player.getPlaybackRateState().available).toBe(false);

    player.playVod(req({ url: 'http://host:8080/movie/u/p/10.mpd?t=1' }));
    expect(player.getPlaybackRateState().available).toBe(false);

    player.playVod(req({ url: 'http://host:8080/movie/u/p/10?output=m3u8' }));
    expect(player.getPlaybackRateState().available).toBe(false);

    player.playVod(req({ url: 'http://host:8080/movie/u/p/10?output_format=mpd' }));
    expect(player.getPlaybackRateState().available).toBe(false);
  });

  it('resets playback speed when starting another VOD item', async () => {
    const video = fakeVideo(3600);
    player.init(video);
    player.playVod(req());
    await player.setPlaybackRate(2);

    player.playVod(req({ itemId: '11', title: 'Movie Two' }));

    expect(video.playbackRate).toBe(1);
    expect(player.getPlaybackRateState()).toEqual({ available: true, rate: 1 });
  });

  it('resyncAV seeks backward by RESYNC_SEEK_BACK on VOD', () => {
    const video = fakeVideo(3600);
    player.init(video);
    player.playVod(req());
    video.currentTime = 900;
    player.resyncAV();
    expect(video.currentTime).toBe(900 - CONFIG.PLAYER.RESYNC_SEEK_BACK);
  });

  it('does not queue a hidden rewind behind the VOD resync message', () => {
    const video = fakeVideo(3600);
    player.init(video);
    player.playVod(req());
    video.currentTime = 900;
    player.resyncAV();
    expect(player.vodRightOpensMenu()).toBe(true);
    player.handleAction('left');
    commitSeek();
    expect(video.currentTime).toBe(900 - CONFIG.PLAYER.RESYNC_SEEK_BACK);
  });

  it('renders the VOD OSD through the Live markup (title + stream info, no .osd-vod)', () => {
    const video = fakeVideo(3600);
    (video as unknown as { videoHeight: number }).videoHeight = 1080;
    player.init(video);
    player.playVod(req());
    video.dispatchEvent(new Event('loadedmetadata'));
    const osd = container.querySelector('#player-osd')!;
    expect(osd.querySelector('.osd-vod')).toBeNull();
    expect(osd.querySelector('.osd-channel-name')?.textContent).toContain('Movie One');
    expect(osd.querySelector('.osd-stream-info')?.textContent).toContain('1080p');
    expect(osd.querySelector('.osd-progress[data-seekbar]')).not.toBeNull();
  });

  it('merges probed codec/fps/HDR into the VOD OSD when the probe resolves', async () => {
    vi.mocked(probeMedia).mockResolvedValue({ videoCodec: 'hvc1', audioCodec: 'ec-3', width: 3840, height: 2160, fps: 24, hdr: 'PQ' });
    const video = fakeVideo(3600);
    (video as unknown as { videoHeight: number }).videoHeight = 2160;
    player.init(video);
    player.playVod(req());
    video.dispatchEvent(new Event('loadedmetadata'));
    await flush(); // let the probe promise resolve and re-render the OSD
    const info = container.querySelector('.osd-stream-info')?.textContent ?? '';
    expect(probeMedia).toHaveBeenCalledWith('http://host:8080/movie/u/p/10.mp4', 'x1|media_probe|vod|10', expect.any(String));
    expect(info).toContain('4K');
    expect(info).toContain('HEVC');
    expect(info).toContain('24fps');
    expect(info).toContain('HDR');
  });

  it('saves the resume point and calls onBack on Back', () => {
    const video = fakeVideo(3600);
    player.init(video);
    const r = req();
    player.playVod(r);
    video.dispatchEvent(new Event('loadedmetadata'));
    video.currentTime = 1200;
    player.handleAction('back');
    expect(StorageService.setResume).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: '10', position: 1200, duration: 3600, ext: 'mp4' }), { keepStart: false });
    expect(r.onBack).toHaveBeenCalled();
    expect(player.isVod()).toBe(false); // stop() cleared VOD state
  });

  it('stores the remaining episode queue with the resume point', () => {
    const video = fakeVideo(1800);
    player.init(video);
    const next = {
      url: 'http://host:8080/series/u/p/e2.mp4', title: 'Series One — S1E2',
      poster: '', accountId: 'x1', itemId: 'e2', kind: 'episode' as const, subtitles: [],
    };
    player.playVod(req({
      itemId: 'e1',
      kind: 'episode',
      episodeQueue: [next],
      watchlistOwner: { kind: 'series', itemId: 's1' },
    }));
    video.currentTime = 300;
    player.handleAction('back');
    expect(StorageService.setResume).toHaveBeenCalledWith(expect.objectContaining({
      itemId: 'e1',
      episodeQueue: [next],
      watchlistOwner: { kind: 'series', itemId: 's1' },
    }), { keepStart: false });
  });

  it('clears resume and Watchlist state when a movie ends', () => {
    const video = fakeVideo(3600);
    player.init(video);
    const r = req();
    vi.mocked(StorageService.removeWatchlist).mockClear();
    player.playVod(r);
    video.dispatchEvent(new Event('ended'));
    expect(StorageService.clearResume).toHaveBeenCalledWith('x1', 'vod', '10');
    expect(StorageService.removeWatchlist).toHaveBeenCalledWith('x1', 'vod', '10');
    expect(StorageService.setCatalogMark).toHaveBeenCalledWith('x1', 'vod', '10', { watched: true });
    expect(r.onBack).toHaveBeenCalled();
  });

  it('keeps Right from opening the menu during the up-next countdown', () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const video = document.createElement('video');
    Object.defineProperty(video, 'duration', { value: 1800, configurable: true });
    container.appendChild(video);
    player.init(video);
    player.playVod(req({ watchlistQueue: [{
      url: 'http://host:8080/movie/u/p/11.mp4', title: 'Movie Two',
      poster: '', accountId: 'x1', itemId: '11', kind: 'vod' as const, subtitles: [],
    }] }));

    video.dispatchEvent(new Event('ended'));
    expect(container.textContent).toContain('Starts in 10 seconds');
    (player as unknown as { osd: { hide(): void } }).osd.hide();
    expect(player.vodRightOpensMenu()).toBe(false);
    player.stop();
  });

  it('counts down and starts the next movie from a Watchlist queue', async () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const video = document.createElement('video');
    Object.defineProperty(video, 'duration', { value: 1800, configurable: true });
    container.appendChild(video);
    player.init(video);
    const next = {
      url: 'http://host:8080/movie/u/p/11.mp4', title: 'Movie Two',
      poster: '', accountId: 'x1', itemId: '11', kind: 'vod' as const, subtitles: [],
    };
    player.playVod(req({ watchlistQueue: [next] }));
    vi.mocked(probeMedia).mockClear();

    video.dispatchEvent(new Event('ended'));
    expect(container.textContent).toContain('Starts in 10 seconds');
    expect(container.textContent).toContain('Movie Two');

    await vi.advanceTimersByTimeAsync(10_000);
    expect(probeMedia).toHaveBeenCalledWith(next.url, 'x1|media_probe|vod|11', expect.any(String));
  });

  describe('Up next in a Watchlist whose unlock session ended', () => {
    const queued = (id: string, title: string) => ({
      url: `http://host:8080/movie/u/p/${id}.mp4`, title,
      poster: '', accountId: 'x1', itemId: id, kind: 'vod' as const, subtitles: [],
    });
    const two = queued('11', 'Movie Two');
    const three = queued('12', 'Movie Three');
    let concealed: string[];
    let video: HTMLVideoElement;

    beforeEach(() => {
      HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
      HTMLMediaElement.prototype.pause = vi.fn();
      HTMLMediaElement.prototype.load = vi.fn();
      concealed = [];
      vi.spyOn(ParentalControlService, 'isConcealed').mockImplementation(({ target }) =>
        target.kind === 'vod-item' && concealed.includes(target.itemId));
      video = document.createElement('video');
      Object.defineProperty(video, 'duration', { value: 1800, configurable: true });
      container.appendChild(video);
      player.init(video);
    });
    afterEach(() => {
      player.stop();
      vi.mocked(ParentalControlService.isConcealed).mockRestore();
    });

    it('passes over a concealed movie', () => {
      player.playVod(req({ watchlistQueue: [two, three] }));
      concealed = ['11'];
      video.dispatchEvent(new Event('ended'));
      expect(container.textContent).toContain('Movie Three');
      expect(container.textContent).not.toContain('Movie Two');
    });

    it('goes back when every movie left is concealed', () => {
      const r = req({ watchlistQueue: [two] });
      player.playVod(r);
      concealed = ['11'];
      video.dispatchEvent(new Event('ended'));
      expect(r.onBack).toHaveBeenCalledTimes(1);
      expect(player.isVod()).toBe(false);
      expect(container.textContent).not.toContain('Movie Two');
    });

    it.each(['OK', 'the last tick'])('never asks the PIN for a movie concealed before %s starts it', trigger => {
      const authorize = vi.fn((_item, action: () => void) => { action(); return true; });
      player = new Player(
        container, () => {}, undefined, undefined, undefined, undefined, undefined, undefined, authorize,
      );
      player.init(video);
      player.playVod(req({ watchlistQueue: [two, three] }));
      video.dispatchEvent(new Event('ended'));
      authorize.mockClear();
      concealed = ['11'];
      if (trigger === 'OK') player.handleAction('select');
      else vi.advanceTimersByTime(10_000);
      expect(authorize).not.toHaveBeenCalled();
      expect(container.textContent).toContain('Movie Three');
      expect(container.textContent).toContain('Starts in 10 seconds');
    });

    it('moves a running countdown on, then leaves once nothing is left', () => {
      const r = req({ watchlistQueue: [two, three] });
      player.playVod(r);
      video.dispatchEvent(new Event('ended'));
      vi.advanceTimersByTime(4000);
      expect(container.textContent).toContain('Movie Two');
      concealed = ['11'];
      player.refreshUpNext();
      expect(container.textContent).toContain('Movie Three');
      expect(container.textContent).toContain('Starts in 10 seconds');
      expect(container.textContent).not.toContain('Movie Two');
      // The first countdown no longer ticks beside the new one.
      vi.advanceTimersByTime(3000);
      expect(container.textContent).toContain('Starts in 7 seconds');

      concealed = ['11', '12'];
      player.refreshUpNext();
      expect(r.onBack).toHaveBeenCalledTimes(1);
      expect(player.isVod()).toBe(false);
    });
  });

  it('leaves the player while a locked next item waits for the PIN', () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    let locked = false;
    let deferred: (() => void) | null = null;
    const authorize = vi.fn((_item, action: () => void) => {
      if (!locked) { action(); return true; }
      deferred = action;
      return false;
    });
    player = new Player(
      container, () => {}, undefined, undefined, undefined, undefined, undefined, undefined, authorize,
    );
    const video = document.createElement('video');
    Object.defineProperty(video, 'duration', { value: 1800, configurable: true });
    container.appendChild(video);
    player.init(video);
    const next = {
      url: 'http://host:8080/movie/u/p/11.mp4', title: 'Movie Two',
      poster: '', accountId: 'x1', itemId: '11', kind: 'vod' as const, subtitles: [],
    };
    const r = req({ watchlistQueue: [next] });
    player.playVod(r);
    video.dispatchEvent(new Event('ended'));
    vi.mocked(r.onBack).mockClear();
    locked = true;

    player.handleAction('select');

    expect(r.onBack).toHaveBeenCalledTimes(1);
    expect(player.isVod()).toBe(false);
    (deferred as unknown as () => void)();
    expect(player.isVod()).toBe(true);
  });

  it.each([false, true])('only skips reauthorization for unchanged episode categories (changed: %s)', changed => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    let locked = false;
    const authorize = vi.fn((_item, action: () => void) => {
      if (!locked) { action(); return true; }
      return false;
    });
    player = new Player(
      container, () => {}, undefined, undefined, undefined, undefined, undefined, undefined, authorize,
    );
    const video = document.createElement('video');
    Object.defineProperty(video, 'duration', { value: 1800, configurable: true });
    container.appendChild(video);
    player.init(video);
    const series = { kind: 'episode' as const, categoryId: 'c1', parentalItemId: 's1' };
    const next = {
      url: 'http://host:8080/series/u/p/e2.mp4', title: 'Series One — S1E2',
      poster: '', accountId: 'x1', itemId: 'e2', subtitles: [], ...series,
      categoryIds: changed ? ['c1', 'c2'] : undefined,
    };
    player.playVod(req({ itemId: 'e1', episodeQueue: [next], ...series }));
    video.dispatchEvent(new Event('ended'));
    locked = true;
    authorize.mockClear();

    player.handleAction('select');

    expect(authorize).toHaveBeenCalledTimes(changed ? 1 : 0);
    expect(player.isVod()).toBe(!changed);
  });

  it('offers playback speed only once the queued item starts playing', async () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const video = document.createElement('video');
    Object.defineProperty(video, 'duration', { value: 1800, configurable: true });
    container.appendChild(video);
    player.init(video);
    const next = {
      url: 'http://host:8080/movie/u/p/11.mp4', title: 'Movie Two',
      poster: '', accountId: 'x1', itemId: '11', kind: 'vod' as const, subtitles: [],
    };
    player.playVod(req({ watchlistQueue: [next] }));

    video.dispatchEvent(new Event('ended'));
    expect(player.getPlaybackRateState().available).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(player.getPlaybackRateState().available).toBe(true);
  });

  function episodeVideo(): HTMLVideoElement {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const video = document.createElement('video');
    Object.defineProperty(video, 'duration', { value: 1800 });
    container.appendChild(video);
    player.init(video);
    return video;
  }

  it('keeps an episode dismissal through deferred reauthorization', () => {
    vi.mocked(StorageService.getUpNextTiming).mockReturnValueOnce('180');
    const authorize = vi.fn((_item, action: () => void) => { action(); return true; });
    player = new Player(
      container, () => {}, undefined, undefined, undefined, undefined, undefined, undefined, authorize,
    );
    const video = episodeVideo();
    const next = { ...req(), kind: 'episode', itemId: 'e2', url: 'http://host/e2.mp4' };
    const current = req({ kind: 'episode', itemId: 'e1', episodeQueue: [next] });
    player.playVod(current);
    player.hideOSD();
    video.currentTime = 1700;
    video.dispatchEvent(new Event('timeupdate'));
    player.handleAction('back');
    expect(player.isVod()).toBe(true);
    player.suspend();
    authorize.mockImplementationOnce(() => false);
    player.resume();
    authorize.mock.calls[1][1]();
    expect(player.isVod()).toBe(true);
    container.querySelector('video')!.dispatchEvent(new Event('ended'));
    expect(player.isVod()).toBe(false);
  });

  it.each(['180', 'off'] as const)('handles episode timing %s without a second countdown', timing => {
    vi.mocked(StorageService.getUpNextTiming).mockReturnValueOnce(timing);
    const video = episodeVideo();
    const next = { ...req(), kind: 'episode', itemId: 'e2', url: 'http://host/e2.mp4' };
    const current = req({ kind: 'episode', itemId: 'e1', episodeQueue: [next] });
    player.playVod(current);
    vi.mocked(probeMedia).mockClear();
    video.dispatchEvent(new Event('ended'));
    expect(container.textContent).not.toContain('Starts in');
    if (timing === 'off') {
      expect(current.onBack).toHaveBeenCalledOnce();
      expect(probeMedia).not.toHaveBeenCalled();
    } else {
      expect(probeMedia).toHaveBeenCalledWith(next.url, 'x1|media_probe|episode|e2', expect.any(String));
    }
  });

  it('counts down and automatically starts the next episode', async () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const video = document.createElement('video');
    Object.defineProperty(video, 'duration', { value: 1800, configurable: true });
    container.appendChild(video);
    player.init(video);
    const next = {
      url: 'http://host:8080/series/u/p/e2.mp4', title: 'Series One — S1E2',
      poster: '', accountId: 'x1', itemId: 'e2', kind: 'episode' as const, subtitles: [],
    };
    player.playVod(req({ itemId: 'e1', kind: 'episode', episodeQueue: [next] }));
    vi.mocked(probeMedia).mockClear();

    video.dispatchEvent(new Event('ended'));
    expect(container.textContent).toContain('Starts in 10 seconds');
    expect(container.textContent).toContain('Series One — S1E2');

    await vi.advanceTimersByTimeAsync(10_000);
    expect(probeMedia).toHaveBeenCalledWith(next.url, 'x1|media_probe|episode|e2', expect.any(String));
    expect(player.isVod()).toBe(true);
  });

  it('moves a series\' place to its next episode when one ends', () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const video = document.createElement('video');
    Object.defineProperty(video, 'duration', { value: 1800, configurable: true });
    container.appendChild(video);
    player.init(video);
    const owner = { kind: 'series' as const, itemId: 's1' };
    const next = {
      url: 'http://host:8080/series/u/p/e3.mkv', title: 'Series One — S1E3',
      poster: '', accountId: 'x1', itemId: 'e3', kind: 'episode' as const, subtitles: [],
      searchMeta: { season: 1, episode: 3, imdbId: '123', tmdbId: '456' }, watchlistOwner: owner,
    };
    const later = { ...next, itemId: 'e4', title: 'Series One — S1E4' };
    vi.mocked(StorageService.getResumeList).mockReturnValueOnce([
      { accountId: 'x1', kind: 'episode', itemId: 'e1', name: '', poster: '', ext: 'mp4',
        position: 600, duration: 1800, updatedAt: 1, watchlistOwner: owner },
      { accountId: 'x1', kind: 'episode', itemId: 'e9', name: '', poster: '', ext: 'mp4',
        position: 600, duration: 1800, updatedAt: 1, watchlistOwner: { kind: 'series', itemId: 's2' } },
    ]);
    vi.mocked(StorageService.clearResume).mockClear();
    vi.mocked(StorageService.setResume).mockClear();
    player.playVod(req({ itemId: 'e2', kind: 'episode', episodeQueue: [next, later], watchlistOwner: owner }));
    video.dispatchEvent(new Event('ended'));

    expect(vi.mocked(StorageService.clearResume).mock.calls).toEqual([
      ['x1', 'episode', 'e1'], ['x1', 'episode', 'e2'],
    ]);
    expect(StorageService.setCatalogMark).toHaveBeenCalledWith('x1', 'episode', 'e2', { watched: true });
    expect(StorageService.setResume).toHaveBeenCalledWith(expect.objectContaining({
      itemId: 'e3', position: 0, ext: 'mkv', season: 1, episode: 3,
      imdbId: '123', tmdbId: '456',
      episodeQueue: [later], watchlistOwner: owner,
    }), { keepStart: true });
    // Leaving during the countdown keeps that place rather than clearing it.
    vi.mocked(StorageService.setResume).mockClear();
    player.handleAction('back');
    expect(StorageService.setResume).not.toHaveBeenCalled();
  });

  it('keeps later episodes\' progress when an earlier one ends', () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const video = document.createElement('video');
    Object.defineProperty(video, 'duration', { value: 1800, configurable: true });
    container.appendChild(video);
    player.init(video);
    const owner = { kind: 'series' as const, itemId: 's1' };
    const point = (itemId: string, episode: number, position: number) => ({
      accountId: 'x1', kind: 'episode' as const, itemId, name: '', poster: '', ext: 'mp4',
      position, duration: 1800, updatedAt: 1, watchlistOwner: owner, season: 1, episode,
    });
    const next = {
      url: 'http://host:8080/series/u/p/e5.mp4', title: 'Series One — S1E5',
      poster: '', accountId: 'x1', itemId: 'e5', kind: 'episode' as const, subtitles: [],
      searchMeta: { season: 1, episode: 5 }, watchlistOwner: owner,
    };
    vi.mocked(StorageService.getResumeList).mockReturnValueOnce([
      point('e3', 3, 300), point('e5', 5, 1200), point('e6', 6, 600),
    ]);
    vi.mocked(StorageService.clearResume).mockClear();
    vi.mocked(StorageService.setResume).mockClear();
    player.playVod(req({
      itemId: 'e4', kind: 'episode', episodeQueue: [next], watchlistOwner: owner,
      searchMeta: { season: 1, episode: 4 },
    }));
    video.dispatchEvent(new Event('ended'));

    expect(vi.mocked(StorageService.clearResume).mock.calls).toEqual([
      ['x1', 'episode', 'e3'], ['x1', 'episode', 'e4'],
    ]);
    expect(StorageService.setResume).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: 'e5', position: 1200, duration: 1800 }), { keepStart: true });
  });

  it('moves a series\' place on when Back leaves an episode in its credits', () => {
    const video = fakeVideo(1800);
    player.init(video);
    const owner = { kind: 'series' as const, itemId: 's1' };
    const next = {
      url: 'http://host:8080/series/u/p/e2.mp4', title: 'Series One — S1E2',
      poster: '', accountId: 'x1', itemId: 'e2', kind: 'episode' as const, subtitles: [],
      watchlistOwner: owner,
    };
    vi.mocked(StorageService.clearResume).mockClear();
    vi.mocked(StorageService.setResume).mockClear();
    player.playVod(req({ itemId: 'e1', kind: 'episode', episodeQueue: [next], watchlistOwner: owner }));
    video.dispatchEvent(new Event('loadedmetadata'));
    video.currentTime = 1780;
    vi.mocked(StorageService.setCatalogMark).mockClear();
    player.handleAction('back');
    expect(StorageService.clearResume).toHaveBeenCalledWith('x1', 'episode', 'e1');
    expect(StorageService.setCatalogMark).toHaveBeenCalledWith('x1', 'episode', 'e1', { watched: true });
    expect(StorageService.setResume).toHaveBeenCalledTimes(1);
    expect(StorageService.setResume).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: 'e2', position: 0 }), { keepStart: true });
  });

  it('finishes a series when Back leaves its final episode in the credits', () => {
    const video = fakeVideo(1800);
    player.init(video);
    const owner = { kind: 'series' as const, itemId: 's1' };
    vi.mocked(StorageService.getResumeList).mockReturnValueOnce([
      { accountId: 'x1', kind: 'episode', itemId: 'e9', name: '', poster: '', ext: 'mp4',
        position: 600, duration: 1800, updatedAt: 1, watchlistOwner: owner },
    ]);
    vi.mocked(StorageService.clearResume).mockClear();
    vi.mocked(StorageService.removeWatchlist).mockClear();
    player.playVod(req({ itemId: 'e9', kind: 'episode', episodeQueue: [], watchlistOwner: owner }));
    video.dispatchEvent(new Event('loadedmetadata'));
    video.currentTime = 1790;
    player.handleAction('back');
    expect(vi.mocked(StorageService.clearResume).mock.calls).toEqual([['x1', 'episode', 'e9']]);
    expect(StorageService.removeWatchlist).toHaveBeenCalledWith('x1', 'series', 's1');
  });

  it('keeps a resumed episode\'s place when it is left near its start', () => {
    const video = fakeVideo(1800);
    player.init(video);
    player.playVod(req({ itemId: 'e1', kind: 'episode', holdsSeriesPlace: true }));
    video.currentTime = 5;
    player.handleAction('back');
    expect(StorageService.setResume).toHaveBeenLastCalledWith(
      expect.objectContaining({ itemId: 'e1', position: 5 }), { keepStart: true });
  });

  it('saves a VOD\'s point when the app is hidden, as at power-off', () => {
    const video = fakeVideo(1800);
    player.init(video);
    player.playVod(req({ itemId: 'e2', kind: 'episode', holdsSeriesPlace: true }));
    video.dispatchEvent(new Event('loadedmetadata'));
    video.currentTime = 900;
    vi.mocked(StorageService.setResume).mockClear();
    player.suspend();
    expect(StorageService.setResume).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: 'e2', position: 900, duration: 1800 }), { keepStart: true });
  });

  it('saves a playing VOD\'s point every checkpoint interval, once its resume seek landed', () => {
    vi.useFakeTimers();
    try {
      const video = fakeVideo(3600);
      player.init(video);
      player.playVod(req({ resumeSecs: 900 }));
      vi.mocked(StorageService.setResume).mockClear();
      vi.advanceTimersByTime(CONFIG.CATCHUP.CHECKPOINT_INTERVAL);
      video.dispatchEvent(new Event('timeupdate'));
      expect(StorageService.setResume).not.toHaveBeenCalled();

      video.dispatchEvent(new Event('loadedmetadata'));
      video.currentTime = 1000;
      video.dispatchEvent(new Event('timeupdate'));
      expect(StorageService.setResume).toHaveBeenCalledTimes(1);
      expect(StorageService.setResume).toHaveBeenCalledWith(
        expect.objectContaining({ itemId: '10', position: 1000 }), { keepStart: false });

      video.currentTime = 1010;
      video.dispatchEvent(new Event('timeupdate'));
      expect(StorageService.setResume).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(CONFIG.CATCHUP.CHECKPOINT_INTERVAL);
      video.dispatchEvent(new Event('timeupdate'));
      expect(StorageService.setResume).toHaveBeenLastCalledWith(
        expect.objectContaining({ itemId: '10', position: 1010 }), { keepStart: false });
    } finally {
      vi.useRealTimers();
    }
  });

  describe('checkpoints', () => {
    const owner = { kind: 'series' as const, itemId: 's1' };
    const checkpoint = (video: HTMLVideoElement) => {
      vi.advanceTimersByTime(CONFIG.CATCHUP.CHECKPOINT_INTERVAL);
      video.dispatchEvent(new Event('timeupdate'));
    };
    const storageCalls = () => [
      StorageService.setResume, StorageService.setResumePoint, StorageService.clearResume,
      StorageService.setCatalogMark, StorageService.removeWatchlist,
    ].map(fn => vi.mocked(fn).mock.calls.length);

    beforeEach(() => {
      vi.useFakeTimers();
      for (const fn of [StorageService.setResume, StorageService.setResumePoint, StorageService.clearResume,
        StorageService.setCatalogMark, StorageService.removeWatchlist]) vi.mocked(fn).mockClear();
    });
    afterEach(() => { vi.useRealTimers(); });

    it('moves a stored point alone, and writes nothing while the point stays', () => {
      vi.mocked(StorageService.setResumePoint).mockReturnValue(true);
      try {
        const video = fakeVideo(1800);
        player.init(video);
        player.playVod(req({ itemId: 'e1', kind: 'episode', episodeQueue: [req({ itemId: 'e2' })], watchlistOwner: owner }));
        video.dispatchEvent(new Event('loadedmetadata'));
        video.currentTime = 600;
        checkpoint(video);
        expect(StorageService.setResumePoint).toHaveBeenCalledWith('x1', 'episode', 'e1', 600, 1800);
        expect(StorageService.setResume).not.toHaveBeenCalled();

        // Paused: the position stays, so neither a checkpoint nor hiding writes.
        checkpoint(video);
        player.suspend();
        expect(StorageService.setResumePoint).toHaveBeenCalledTimes(1);
      } finally {
        vi.mocked(StorageService.setResumePoint).mockReturnValue(false);
      }
    });

    it('never finishes an episode in its credits, so a seek back keeps it going', () => {
      const video = fakeVideo(1800);
      player.init(video);
      player.playVod(req({ itemId: 'e1', kind: 'episode', episodeQueue: [req({ itemId: 'e2' })], watchlistOwner: owner }));
      video.dispatchEvent(new Event('loadedmetadata'));
      video.currentTime = 1790;
      checkpoint(video);
      player.suspend();
      expect(storageCalls()).toEqual([0, 0, 0, 0, 0]);

      video.currentTime = 1200;
      checkpoint(video);
      expect(StorageService.setResume).toHaveBeenCalledWith(
        expect.objectContaining({ itemId: 'e1', position: 1200 }), { keepStart: false });
      expect(StorageService.clearResume).not.toHaveBeenCalled();
      expect(StorageService.setCatalogMark).not.toHaveBeenCalled();
    });

    it('leaves the stored point alone when hidden before the resume seek lands', () => {
      const video = fakeVideo(3600);
      player.init(video);
      player.playVod(req({ resumeSecs: 900 }));
      player.suspend();
      expect(storageCalls()).toEqual([0, 0, 0, 0, 0]);
    });
  });

  it('finishes an episode when CH+ leaves it while the credits prompt shows', () => {
    vi.mocked(StorageService.getUpNextTiming).mockReturnValueOnce('180');
    const video = episodeVideo();
    const owner = { kind: 'series' as const, itemId: 's1' };
    const next = {
      url: 'http://host:8080/series/u/p/e2.mp4', title: 'Series One — S1E2',
      poster: '', accountId: 'x1', itemId: 'e2', kind: 'episode' as const, subtitles: [],
      watchlistOwner: owner,
    };
    player.playVod(req({ itemId: 'e1', kind: 'episode', episodeQueue: [next], watchlistOwner: owner }));
    player.hideOSD();
    video.currentTime = 1700;
    video.dispatchEvent(new Event('timeupdate'));
    expect(player.upNextPromptVisible()).toBe(true);
    vi.mocked(StorageService.clearResume).mockClear();
    vi.mocked(StorageService.setResume).mockClear();

    player.handleAction('channel_up');

    expect(StorageService.clearResume).toHaveBeenCalledWith('x1', 'episode', 'e1');
    expect(StorageService.setCatalogMark).toHaveBeenCalledWith('x1', 'episode', 'e1', { watched: true });
    expect(StorageService.setResume).not.toHaveBeenCalledWith(
      expect.objectContaining({ itemId: 'e1' }), expect.anything());
    expect(StorageService.setResume).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: 'e2', position: 0 }), { keepStart: true });
  });

  describe('episode skips', () => {
    const owner = { kind: 'series' as const, itemId: 's1' };
    const ep = (n: number) => ({
      url: `http://host:8080/series/u/p/e${n}.mp4`, title: `Series One — S1E${n}`, poster: '',
      accountId: 'x1', itemId: `e${n}`, kind: 'episode' as const, subtitles: [],
      categoryId: 'c1', parentalItemId: 's1', watchlistOwner: owner,
    });
    const playing = () => (player as unknown as { vod: {
      itemId: string; resumeSecs: number; holdsSeriesPlace?: boolean;
      episodeQueue?: { itemId: string }[]; previousEpisodes?: { itemId: string }[];
    } | null }).vod;
    const ids = (items?: { itemId: string }[]) => (items ?? []).map((item) => item.itemId);

    beforeEach(() => {
      HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
      HTMLMediaElement.prototype.pause = vi.fn();
      HTMLMediaElement.prototype.load = vi.fn();
      const video = document.createElement('video');
      Object.defineProperty(video, 'duration', { value: 1800, configurable: true });
      container.appendChild(video);
      player.init(video);
      vi.mocked(StorageService.setResume).mockClear();
    });

    it('steps CH+ and CH- through the series, keeping each episode\'s point', () => {
      player.playVod(req({ ...ep(2), resumeSecs: 0, previousEpisodes: [ep(1)], episodeQueue: [ep(3), ep(4)] }));
      vi.mocked(StorageService.getResume).mockImplementation((_a, _k, id) => id === 'e3'
        ? { accountId: 'x1', kind: 'episode', itemId: 'e3', name: '', poster: '', ext: 'mp4',
            position: 300, duration: 1800, updatedAt: 1 }
        : null);
      document.querySelector<HTMLVideoElement>('video')!.currentTime = 600;

      player.handleAction('channel_up');
      expect(StorageService.setResume).toHaveBeenCalledWith(
        expect.objectContaining({ itemId: 'e2', position: 600 }), { keepStart: false });
      expect(playing()).toMatchObject({ itemId: 'e3', resumeSecs: 300, holdsSeriesPlace: true });
      expect(ids(playing()?.previousEpisodes)).toEqual(['e1', 'e2']);
      expect(ids(playing()?.episodeQueue)).toEqual(['e4']);

      player.handleAction('channel_down');
      expect(playing()).toMatchObject({ itemId: 'e2', resumeSecs: 0 });
      expect(ids(playing()?.previousEpisodes)).toEqual(['e1']);
      expect(ids(playing()?.episodeQueue)).toEqual(['e3', 'e4']);
      vi.mocked(StorageService.getResume).mockReturnValue(null);
    });

    it('starts the next episode at once while its countdown runs, but never steps back from it', () => {
      vi.useFakeTimers();
      try {
        player.playVod(req({ ...ep(1), resumeSecs: 0, episodeQueue: [ep(2)] }));
        const video = document.querySelector<HTMLVideoElement>('video')!;
        video.currentTime = 1800;
        video.dispatchEvent(new Event('ended'));
        const internals = player as unknown as { upNext: { isRunning(): boolean } };
        expect(internals.upNext.isRunning()).toBe(true);
        expect(player.skipEpisode(-1)).toBe(false);
        expect(internals.upNext.isRunning()).toBe(true);
        expect(player.skipEpisode(1)).toBe(true);
        expect(internals.upNext.isRunning()).toBe(false);
        expect(playing()?.itemId).toBe('e2');
      } finally {
        vi.useRealTimers();
      }
    });

    it('starts the next episode on CH+ while its countdown runs, as its skip control does', () => {
      vi.useFakeTimers();
      try {
        player.playVod(req({ ...ep(1), resumeSecs: 0, episodeQueue: [ep(2)] }));
        const video = document.querySelector<HTMLVideoElement>('video')!;
        video.currentTime = 1800;
        video.dispatchEvent(new Event('ended'));
        const internals = player as unknown as { upNext: { isRunning(): boolean } };
        player.handleAction('channel_down');
        expect(internals.upNext.isRunning()).toBe(true);
        const wheel = vi.spyOn(KeyHandler, 'isWheelAction').mockReturnValue(true);
        player.handleAction('channel_up');
        wheel.mockRestore();
        expect(internals.upNext.isRunning()).toBe(true);
        player.handleAction('channel_up');
        expect(internals.upNext.isRunning()).toBe(false);
        expect(playing()?.itemId).toBe('e2');
      } finally {
        vi.useRealTimers();
      }
    });

    it('opens one stream for a run of presses, once they settle', async () => {
      vi.useFakeTimers();
      try {
        player.playVod(req({ ...ep(1), resumeSecs: 0, episodeQueue: [ep(2), ep(3), ep(4)] }));
        vi.mocked(probeMedia).mockClear();
        player.handleAction('channel_up');
        player.handleAction('channel_up');
        expect(playing()?.itemId).toBe('e3');
        expect(container.querySelector('.osd-channel-name')?.textContent).toContain('S1E3');
        expect(probeMedia).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(CONFIG.PLAYER.EPISODE_SKIP_SETTLE_MS);
        expect(vi.mocked(probeMedia).mock.calls.map((call) => call[1])).toEqual(['x1|media_probe|episode|e3']);
        expect(ids(playing()?.previousEpisodes)).toEqual(['e1', 'e2']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores the wheel', () => {
      player.playVod(req({ ...ep(2), resumeSecs: 0, previousEpisodes: [ep(1)], episodeQueue: [ep(3)] }));
      const wheel = vi.spyOn(KeyHandler, 'isWheelAction').mockReturnValue(true);
      player.handleAction('channel_up');
      expect(playing()?.itemId).toBe('e2');
      expect(StorageService.setResume).not.toHaveBeenCalled();
      wheel.mockRestore();
      player.handleAction('channel_up');
      expect(playing()?.itemId).toBe('e3');
    });

    it('leaves an episode still starting without its startup timeout closing the player', async () => {
      const r = req({ ...ep(1), resumeSecs: 0, episodeQueue: [ep(2)] });
      player.playVod(r);
      document.querySelector<HTMLVideoElement>('video')!.dispatchEvent(new Event('loadstart'));
      vi.mocked(showToast).mockClear();
      vi.mocked(probeMedia).mockClear();
      await vi.advanceTimersByTimeAsync(CONFIG.PLAYER.STARTUP_TIMEOUT - 100);
      player.handleAction('channel_up');
      await vi.advanceTimersByTimeAsync(CONFIG.PLAYER.EPISODE_SKIP_SETTLE_MS);
      expect(showToast).not.toHaveBeenCalled();
      expect(r.onBack).not.toHaveBeenCalled();
      expect(playing()?.itemId).toBe('e2');
      expect(vi.mocked(probeMedia).mock.calls.map((call) => call[1])).toEqual(['x1|media_probe|episode|e2']);
    });

    it('drops the episode left\'s stream info, subtitles and menu while a skip is pending', async () => {
      vi.mocked(probeMedia).mockResolvedValue({ videoCodec: 'hvc1', audioCodec: 'ec-3', width: 3840, height: 2160, fps: 24, hdr: '' });
      player.playVod(req({ ...ep(1), resumeSecs: 0, episodeQueue: [ep(2)] }));
      await flush();
      const info = () => container.querySelector('.osd-stream-info')?.textContent ?? '';
      expect(info()).toContain('HEVC');
      const tracks = (player as unknown as { tracks: { stop(): void } }).tracks;
      const stopTracks = vi.spyOn(tracks, 'stop');
      player.handleAction('channel_up');
      expect(info()).not.toContain('HEVC');
      expect(stopTracks).toHaveBeenCalled();
      expect(player.vodRightOpensMenu()).toBe(false);
    });

    it('starts a skip pending when the app hides only once it is back', async () => {
      player.playVod(req({ ...ep(1), resumeSecs: 0, episodeQueue: [ep(2)] }));
      vi.mocked(probeMedia).mockClear();
      player.handleAction('channel_up');
      player.suspend();
      await vi.advanceTimersByTimeAsync(CONFIG.PLAYER.EPISODE_SKIP_SETTLE_MS);
      expect(probeMedia).not.toHaveBeenCalled();
      player.resume();
      expect(playing()?.itemId).toBe('e2');
      expect(vi.mocked(probeMedia).mock.calls.map((call) => call[1])).toEqual(['x1|media_probe|episode|e2']);
    });

    it('steps back from the credits without finishing the series', () => {
      vi.mocked(StorageService.removeWatchlist).mockClear();
      player.playVod(req({ ...ep(3), resumeSecs: 0, previousEpisodes: [ep(1), ep(2)], episodeQueue: [] }));
      document.querySelector<HTMLVideoElement>('video')!.currentTime = 1790;
      player.handleAction('channel_down');
      expect(playing()?.itemId).toBe('e2');
      expect(StorageService.removeWatchlist).not.toHaveBeenCalled();
      expect(StorageService.setResume).toHaveBeenCalledTimes(1);
      expect(StorageService.setResume).toHaveBeenCalledWith(
        expect.objectContaining({ itemId: 'e3', position: 1790 }), { keepStart: false });
    });

    it('stays put at the series\' ends, on a movie, and on CH- during the up-next countdown', () => {
      player.playVod(req({ ...ep(1), resumeSecs: 0, episodeQueue: [] }));
      player.handleAction('channel_down');
      player.handleAction('channel_up');
      expect(playing()?.itemId).toBe('e1');

      player.playVod(req({ previousEpisodes: [ep(1)], episodeQueue: [ep(2)] }));
      player.handleAction('channel_up');
      expect(playing()?.itemId).toBe('10');

      player.playVod(req({ ...ep(1), resumeSecs: 0, episodeQueue: [ep(2), ep(3)] }));
      document.querySelector<HTMLVideoElement>('video')!.dispatchEvent(new Event('ended'));
      expect(playing()?.itemId).toBe('e2');
      expect(ids(playing()?.previousEpisodes)).toEqual(['e1']);
      player.handleAction('channel_down');
      expect(playing()?.itemId).toBe('e2');
      expect(container.textContent).toContain('Starts in 10 seconds');
    });
  });

  it('removes a series from Watchlist only after its final episode', () => {
    const video = fakeVideo(1800);
    player.init(video);
    vi.mocked(StorageService.removeWatchlist).mockClear();
    player.playVod(req({
      itemId: 'e2',
      kind: 'episode',
      episodeQueue: [],
      watchlistOwner: { kind: 'series', itemId: 's1' },
    }));
    video.dispatchEvent(new Event('ended'));
    expect(StorageService.removeWatchlist).toHaveBeenCalledWith('x1', 'series', 's1');
  });

  it('keeps a series in Watchlist when another episode remains', () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const video = document.createElement('video');
    Object.defineProperty(video, 'duration', { value: 1800, configurable: true });
    container.appendChild(video);
    player.init(video);
    vi.mocked(StorageService.removeWatchlist).mockClear();
    player.playVod(req({
      itemId: 'e1',
      kind: 'episode',
      watchlistOwner: { kind: 'series', itemId: 's1' },
      episodeQueue: [{
        url: 'http://host/series/e2.mp4', title: 'Series One — S1E2',
        poster: '', accountId: 'x1', itemId: 'e2', kind: 'episode', subtitles: [],
        watchlistOwner: { kind: 'series', itemId: 's1' },
      }],
    }));
    video.dispatchEvent(new Event('ended'));
    expect(StorageService.removeWatchlist).not.toHaveBeenCalled();
  });

  it('cancels the next-episode countdown with Back', () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const video = document.createElement('video');
    Object.defineProperty(video, 'duration', { value: 1800, configurable: true });
    container.appendChild(video);
    player.init(video);
    const r = req({
      itemId: 'e1',
      kind: 'episode',
      episodeQueue: [{
        url: 'http://host:8080/series/u/p/e2.mp4', title: 'Series One — S1E2',
        poster: '', accountId: 'x1', itemId: 'e2', kind: 'episode', subtitles: [],
      }],
    });
    player.playVod(r);
    video.dispatchEvent(new Event('ended'));
    player.handleAction('back');

    expect(r.onBack).toHaveBeenCalledTimes(1);
    expect(player.isVod()).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(r.onBack).toHaveBeenCalledTimes(1);
  });

  it('ignores channel up/down in VOD mode', () => {
    const video = fakeVideo(3600);
    player.init(video);
    player.playVod(req());
    expect(() => { player.handleAction('channel_up'); player.handleAction('up'); }).not.toThrow();
    expect(player.isVod()).toBe(true);
  });

  it('routes a playback error to onBack, not a channel change', () => {
    const video = fakeVideo(3600);
    player.init(video);
    const r = req();
    player.playVod(r);
    playlistMock.channels = [{}, {}]; // non-empty so a stray channelUp would fire
    playlistMock.getByIndex.mockClear();
    vi.mocked(showToast).mockClear();
    video.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(3000); // let any (unwanted) channelUp timer run
    expect(r.onBack).toHaveBeenCalled();
    expect(player.isVod()).toBe(false);
    expect(playlistMock.getByIndex).not.toHaveBeenCalled(); // no channel playback
    expect(showToast).toHaveBeenCalled();
  });

  it('surfaces a source the element refused, which fires no error event', () => {
    const video = fakeVideo(3600);
    // NETWORK_NO_SOURCE: every <source> was skipped, so no 'error' ever arrives.
    Object.assign(video, { readyState: 0, networkState: 3 });
    player.init(video);
    const r = req({ url: 'http://host:8080/movie/u/p/10.mkv' });
    player.playVod(r);
    video.dispatchEvent(new Event('loadstart'));
    vi.mocked(showToast).mockClear();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.advanceTimersByTime(CONFIG.PLAYER.STARTUP_POLL_MS);

    // A rejected source never becomes currentSrc, so the URL comes from the request.
    const detail = logged.mock.calls[0].join(' ');
    expect(detail).toContain('extension=mkv');
    expect(detail).toContain('url=http://host:8080/movie/***/***/10.mkv');
    logged.mockRestore();
    expect(showToast).toHaveBeenCalledWith('Unable to play this video.');
    expect(r.onBack).toHaveBeenCalled();
    expect(player.isVod()).toBe(false);
  });

  it('surfaces a VOD stream that never produces a frame', () => {
    const video = fakeVideo(3600);
    Object.assign(video, { readyState: 0, networkState: 2 }); // NETWORK_LOADING forever
    player.init(video);
    const r = req();
    player.playVod(r);
    video.dispatchEvent(new Event('loadstart'));
    vi.mocked(showToast).mockClear();

    vi.advanceTimersByTime(CONFIG.PLAYER.STARTUP_TIMEOUT);

    expect(showToast).toHaveBeenCalledWith('Unable to play this video.');
    expect(r.onBack).toHaveBeenCalled();
  });

  it('logs the Luna stream URL, not the placeholder, when a Luna start fails', () => {
    const video = fakeVideo(3600);
    Object.assign(video, { readyState: 0, networkState: 2 });
    Object.defineProperty(video, 'currentSrc', {
      configurable: true, get: () => `http://app/${CONFIG.PLAYER.LUNA_MEDIA_PLACEHOLDER}`,
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    player.init(video);
    const pipeline = (player as unknown as { pipeline: { lunaStreamUrl(): string } }).pipeline;
    vi.spyOn(pipeline, 'lunaStreamUrl').mockReturnValue('http://host/live/u/p/1.m3u8');
    player.playVod(req());
    video.dispatchEvent(new Event('loadstart'));

    vi.advanceTimersByTime(CONFIG.PLAYER.STARTUP_TIMEOUT);

    const line = error.mock.calls.map(args => args.join(' '))
      .find(text => text.includes('event=playback.startup.failed'));
    expect(line).toContain(diagnosticStreamUrl('http://host/live/u/p/1.m3u8'));
    expect(line).not.toContain(CONFIG.PLAYER.LUNA_MEDIA_PLACEHOLDER);
  });

  it('does not read the element\'s reload after a Luna fallback as a refused source', () => {
    const video = fakeVideo(3600);
    Object.assign(video, { readyState: 0, networkState: 2 });
    player.init(video);
    player.playVod(req());
    video.dispatchEvent(new Event('loadstart'));
    vi.advanceTimersByTime(CONFIG.PLAYER.LUNA_MEDIA_DEADLINE_MS - 200);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(showToast).mockClear();

    // The fallback reloads the element, which reads NETWORK_NO_SOURCE until
    // resource selection runs in a later task.
    const pipeline = player as unknown as {
      pipeline: { callbacks: { onPlaybackPathChange(): void } };
    };
    pipeline.pipeline.callbacks.onPlaybackPathChange();
    Object.assign(video, { networkState: 3 });
    setTimeout(() => {
      Object.assign(video, { networkState: 2 });
      video.dispatchEvent(new Event('loadstart'));
    }, 300);
    vi.advanceTimersByTime(CONFIG.PLAYER.STARTUP_POLL_MS * 2);

    expect(error.mock.calls.map(args => args.join(' ')).join('\n'))
      .not.toContain('event=playback.startup.failed');
    expect(showToast).not.toHaveBeenCalled();
    expect(player.isVod()).toBe(true);
  });

  it('stops watching once the stream starts', () => {
    const video = fakeVideo(3600);
    Object.assign(video, { readyState: 0, networkState: 2 });
    player.init(video);
    player.playVod(req());
    video.dispatchEvent(new Event('loadstart'));
    vi.mocked(showToast).mockClear();
    Object.assign(video, { readyState: 4 });

    vi.advanceTimersByTime(CONFIG.PLAYER.STARTUP_TIMEOUT * 2);

    expect(showToast).not.toHaveBeenCalled();
    expect(player.isVod()).toBe(true);
  });

  it('does not fail a VOD that was still loading when the app was hidden', () => {
    const video = fakeVideo(3600);
    Object.assign(video, { readyState: 0, networkState: 2 });
    player.init(video);
    const r = req();
    player.playVod(r);
    video.dispatchEvent(new Event('loadstart'));
    vi.mocked(showToast).mockClear();

    player.suspend();
    vi.advanceTimersByTime(CONFIG.PLAYER.STARTUP_TIMEOUT * 2);

    expect(showToast).not.toHaveBeenCalled();
    expect(r.onBack).not.toHaveBeenCalled();
  });

  it('does not re-arm the startup watchdog for a VOD that already played', () => {
    const video = fakeVideo(3600);
    Object.assign(video, { readyState: 0, networkState: 2 });
    player.init(video);
    const r = req();
    player.playVod(r);
    video.dispatchEvent(new Event('loadstart'));
    video.dispatchEvent(new Event('loadeddata')); // first frame decoded
    player.suspend();
    // Back from hidden mid-seek: readyState drops below HAVE_CURRENT_DATA
    // without the stream having failed to start.
    Object.assign(video, { readyState: 1 });
    vi.mocked(showToast).mockClear();

    player.resume();
    vi.advanceTimersByTime(CONFIG.PLAYER.STARTUP_TIMEOUT * 2);

    expect(showToast).not.toHaveBeenCalled();
    expect(r.onBack).not.toHaveBeenCalled();
  });

  it('does not clobber the resume point when Back is pressed before metadata loads', () => {
    const video = fakeVideo(NaN); // duration NaN — metadata not loaded yet
    player.init(video);
    const r = req();
    player.playVod(r);
    vi.mocked(StorageService.setResume).mockClear();
    player.handleAction('back');
    expect(StorageService.setResume).not.toHaveBeenCalled();
    expect(r.onBack).toHaveBeenCalled();
  });
});

describe('containerMime', () => {
  it('maps reliably recognized progressive extensions to their MIME', () => {
    expect(containerMime('http://host/movie/u/p/10.mp4')).toBe('video/mp4');
    expect(containerMime('http://host/movie/u/p/10.m4v')).toBe('video/mp4');
    expect(containerMime('http://host/movie/u/p/10.ts')).toBe('video/mp2t');
  });

  it('ignores query strings and fragments when reading the extension', () => {
    expect(containerMime('http://host/movie/u/p/10.mp4?token=x')).toBe('video/mp4');
    expect(containerMime('http://host/movie/u/p/10.mkv#frag')).toBe('');
  });

  it('claims no type for containers without reliable webOS MIME recognition', () => {
    expect(containerMime('http://host/movie/u/p/10.mkv')).toBe('');
    expect(containerMime('http://host/movie/u/p/10.avi')).toBe('');
    expect(containerMime('http://host/movie/u/p/10.mov')).toBe('');
    expect(containerMime('http://host/movie/u/p/10.webm')).toBe('');
  });

  it('claims no type for unknown or extension-less URLs', () => {
    expect(containerMime('http://host/movie/u/p/10.xyz')).toBe('');
    expect(containerMime('http://host/movie/u/p/10')).toBe('');
  });
});

describe('extFromUrl', () => {
  it('reads the lowercased extension, ignoring query and fragment', () => {
    expect(extFromUrl('http://host/movie/u/p/10.MP4')).toBe('mp4');
    expect(extFromUrl('http://host/series/u/p/e1.mkv?token=x')).toBe('mkv');
    expect(extFromUrl('http://host/series/u/p/e1.avi#frag')).toBe('avi');
    expect(extFromUrl('http://host/movie/u/p/10')).toBe('');
  });
});

describe('sniffStreamContentType', () => {
  it('recognizes an MPEG-TS body served as application/octet-stream', () => {
    const prefix = new Uint8Array(900);
    prefix[300] = 0x47;
    prefix[488] = 0x47;
    prefix[676] = 0x47;
    expect(sniffStreamContentType('application/octet-stream', prefix)).toBe('video/mp2t');
  });

  it('recognizes an HLS body served as application/octet-stream', () => {
    const prefix = new TextEncoder().encode('#EXTM3U\n#EXT-X-VERSION:3');
    expect(sniffStreamContentType('application/octet-stream', prefix))
      .toBe('application/vnd.apple.mpegurl');
  });

  it('leaves unknown binary and specific response types unchanged', () => {
    expect(sniffStreamContentType('application/octet-stream', new Uint8Array([1, 2, 3])))
      .toBe('application/octet-stream');
    expect(sniffStreamContentType('video/mp2t; charset=binary', new Uint8Array()))
      .toBe('video/mp2t');
  });
});

describe('stream routing', () => {
  it('classifies stream URLs by extension path or query parameter', () => {
    expect(streamUrlMime('http://host/live/ch1.TS?token=x')).toBe('video/mp2t');
    expect(streamUrlMime('http://host/live?id=ch1&extension=ts#fragment')).toBe('video/mp2t');
    expect(streamUrlMime('http://host/live/ch1.FLV#fragment')).toBe('video/x-flv');
    expect(streamUrlMime('http://host/live?extension=FLV&token=x')).toBe('video/x-flv');
    expect(streamUrlMime('http://host/live/ch1.m3u8?token=x'))
      .toBe('application/vnd.apple.mpegurl');
    expect(streamUrlMime('http://host/live?extension=flv2')).toBe('');
  });

  it('groups extension-less channels by origin and route prefix', () => {
    expect(streamRouteKey('http://host/play/ch1')).toBe('http://host/play');
    expect(streamRouteKey('http://host/play/ch2?token=x')).toBe('http://host/play');
    expect(streamRouteKey('http://host/catchup/ch1')).toBe('http://host/catchup');
    expect(streamRouteKey('not a url')).toBe('');
  });

  it('separates routes by the requested live output format', () => {
    // The same route serves a different container per requested format, so a
    // probe of one must not classify the other.
    expect(streamRouteKey('http://host/live/ch1?output_format=m3u8'))
      .toBe('http://host/live?output=m3u8');
    expect(streamRouteKey('http://host/live/ch1?output_format=ts'))
      .toBe('http://host/live?output=ts');
    expect(streamRouteKey('http://host/live/ch1?output=m3u8'))
      .toBe('http://host/live?output=m3u8');
    expect(streamRouteKey('http://host/live/ch1?output_format=ts&token=x'))
      .toBe('http://host/live?output=ts');
  });

  it('redacts stream credentials while retaining diagnostic routing data', () => {
    expect(diagnosticStreamUrl(
      'http://user:pass@host/timeshift/u1/p1/60/start/42.ts?token=x&start=10&end=20',
    )).toBe(
      'http://***:***@host/timeshift/***/***/60/start/42.ts?token=***&start=10&end=20',
    );
    expect(diagnosticStreamUrl(
      'http://host/catchup/ch1.m3u8?start=10&end=20&auth=secret',
    )).toBe('http://host/catchup/ch1.m3u8?start=10&end=20&auth=***');
  });

  it('redacts the whole local proxy token and treats the upstream URL as a direct one', () => {
    const token = 'ab'.repeat(16);
    expect(diagnosticStreamUrl(
      `http://127.0.0.1:8080/p/${token}/http/host/live/u1/p1/1.ts?token=x&start=10`,
    )).toBe('http://127.0.0.1:8080/p/***/http/host/live/***/***/1.ts?token=***&start=10');
    expect(diagnosticStreamUrl(`http://127.0.0.1:8080/p/${token}/https/host:8443/a.m3u8`))
      .toBe('http://127.0.0.1:8080/p/***/https/host:8443/a.m3u8');
  });

  it('maps detected content types to native MIME values', () => {
    expect(streamMime('video/mp2t')).toBe('video/mp2t');
    expect(streamMime('video/x-flv')).toBe('video/x-flv');
    expect(streamMime('video/mp4; charset=binary')).toBe('video/mp4');
    expect(streamMime('application/vnd.apple.mpegurl')).toBe('application/vnd.apple.mpegurl');
    expect(streamMime('application/octet-stream')).toBe('');
    expect(streamMime('')).toBe('');
  });
});

describe('Player catch-up save/restore lifecycle', () => {
  // Outer beforeEach provides: player (with fakeVideo(120) via player.init(video)), video
  const setCatchupProgress = () => vi.mocked(StorageService.setCatchupProgress);

  beforeEach(() => {
    setCatchupProgress().mockClear();
  });

  it('applies resumeSecs from CatchupInfo on loadedmetadata', () => {
    player.play(0, { ...CATCHUP, resumeSecs: 45 });
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(video.currentTime).toBe(45);
  });

  it('restores and persists progress for Xtream catch-up', async () => {
    playlistMock.getByIndex.mockReturnValue(XTREAM_CHANNEL);
    const start = Date.UTC(2026, 6, 21, 19, 30) / 1000;
    player.play(0, {
      ...CATCHUP,
      start,
      end: start + 3600,
      resumeSecs: 45,
    });
    await flush();

    expect(video.src).toContain('/timeshift/u1/p1/60/2026-07-21:15-30/42.ts');
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(video.currentTime).toBe(45);

    video.currentTime = 70;
    setCatchupProgress().mockClear();
    video.dispatchEvent(new Event('seeked'));
    expect(setCatchupProgress()).toHaveBeenCalledWith(
      expect.objectContaining({
        channelKey: channelKey(XTREAM_CHANNEL),
        progStart: start * 1000,
        progEnd: (start + 3600) * 1000,
        position: 70,
      }),
      XTREAM_CHANNEL.catchupDays,
    );
  });

  it('clamps resumeSecs to duration-1 if it would overshoot', () => {
    player.play(0, { ...CATCHUP, resumeSecs: 999 });
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(video.currentTime).toBe(119); // Math.min(999, 120-1)
  });

  it('does not seek when resumeSecs is absent', () => {
    player.play(0, CATCHUP);
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(video.currentTime).toBe(0);
  });

  it('saves on pause with channelKey, progStart epoch ms, and position', () => {
    player.play(0, CATCHUP);
    video.currentTime = 60;
    setCatchupProgress().mockClear();
    player.handleAction('pause');
    expect(setCatchupProgress()).toHaveBeenCalledWith(
      expect.objectContaining({
        channelKey: channelKey(CHANNEL),
        progStart: CATCHUP.start * 1000,
        progEnd: CATCHUP.end * 1000,
        title: CATCHUP.title,
        description: CATCHUP.description,
        icon: CATCHUP.icon,
        position: 60,
      }),
      CHANNEL.catchupDays,
    );
  });

  it('saves on seeked', () => {
    player.play(0, CATCHUP);
    video.currentTime = 50;
    setCatchupProgress().mockClear();
    video.dispatchEvent(new Event('seeked'));
    expect(setCatchupProgress()).toHaveBeenCalledWith(
      expect.objectContaining({ position: 50 }),
      CHANNEL.catchupDays,
    );
  });

  it('saves on stop (back action)', () => {
    player.play(0, CATCHUP);
    video.currentTime = 70;
    setCatchupProgress().mockClear();
    player.handleAction('back');
    expect(setCatchupProgress()).toHaveBeenCalledWith(
      expect.objectContaining({ position: 70 }),
      CHANNEL.catchupDays,
    );
  });

  it('saves on channel switch (channelUp)', () => {
    player.play(0, CATCHUP);
    video.currentTime = 80;
    setCatchupProgress().mockClear();
    player.channelUp();
    expect(setCatchupProgress()).toHaveBeenCalledWith(
      expect.objectContaining({ position: 80 }),
      CHANNEL.catchupDays,
    );
  });

  it('saves on switching to VOD (playVod)', () => {
    player.play(0, CATCHUP);
    video.currentTime = 90;
    setCatchupProgress().mockClear();
    player.playVod({
      url: 'http://host/movie.mp4', title: 'Movie', poster: '',
      accountId: 'x1', itemId: '1', kind: 'vod', resumeSecs: 0,
      subtitles: [], onBack: vi.fn(),
    });
    expect(setCatchupProgress()).toHaveBeenCalledWith(
      expect.objectContaining({ position: 90 }),
      CHANNEL.catchupDays,
    );
  });

  it('throttles periodic saves to CHECKPOINT_INTERVAL via timeupdate', () => {
    player.play(0, CATCHUP);
    setCatchupProgress().mockClear();

    // First timeupdate — no time elapsed, no save.
    video.currentTime = 15;
    video.dispatchEvent(new Event('timeupdate'));
    expect(setCatchupProgress()).not.toHaveBeenCalled();

    // Advance past CHECKPOINT_INTERVAL.
    vi.advanceTimersByTime(CONFIG.CATCHUP.CHECKPOINT_INTERVAL + 100);
    video.currentTime = 45;
    video.dispatchEvent(new Event('timeupdate'));
    expect(setCatchupProgress()).toHaveBeenCalledTimes(1);
    expect(setCatchupProgress()).toHaveBeenCalledWith(
      expect.objectContaining({ position: 45 }),
      CHANNEL.catchupDays,
    );

    // Another timeupdate immediately after — still within interval, no second save.
    setCatchupProgress().mockClear();
    video.currentTime = 46;
    video.dispatchEvent(new Event('timeupdate'));
    expect(setCatchupProgress()).not.toHaveBeenCalled();
  });

  it('does not save on timeupdate for live playback (no catch-up)', () => {
    player.play(0); // live, no catchup
    setCatchupProgress().mockClear();
    vi.advanceTimersByTime(CONFIG.CATCHUP.CHECKPOINT_INTERVAL + 100);
    video.dispatchEvent(new Event('timeupdate'));
    expect(setCatchupProgress()).not.toHaveBeenCalled();
  });

  it('marks completed=true when the ended event fires on a catch-up stream', () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const v = document.createElement('video');
    Object.defineProperty(v, 'duration', { value: 120, configurable: true });
    container.appendChild(v);
    player.init(v);

    player.play(0, CATCHUP);
    v.currentTime = 118;
    setCatchupProgress().mockClear();
    v.dispatchEvent(new Event('ended'));
    expect(setCatchupProgress()).toHaveBeenCalledWith(
      expect.objectContaining({ completed: true }),
      CHANNEL.catchupDays,
    );
  });

  it('saves with current position before suspend and queues that position for resume', () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const v = document.createElement('video');
    Object.defineProperty(v, 'duration', { value: 120, configurable: true });
    // suspend() only saves when the element was playing; a real DOM element is always paused
    // without an actual src, so override paused to simulate the playing state.
    Object.defineProperty(v, 'paused', { get: () => false, configurable: true });
    container.appendChild(v);
    player.init(v);

    player.play(0, CATCHUP);
    v.currentTime = 55;
    setCatchupProgress().mockClear();

    player.suspend();
    // Progress saved with the pre-suspend position before the element was destroyed.
    expect(setCatchupProgress()).toHaveBeenCalledWith(
      expect.objectContaining({ position: 55 }),
      CHANNEL.catchupDays,
    );

    // After resume(), play() must queue 55 as the resume position.
    player.resume();
    const p = player as unknown as { pendingResumeSecs: number };
    expect(p.pendingResumeSecs).toBe(55);
  });

  it('preserves a pending resume seek when suspended before loadedmetadata applies it', () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const v = document.createElement('video');
    Object.defineProperty(v, 'duration', { value: 120, configurable: true });
    Object.defineProperty(v, 'paused', { get: () => false, configurable: true });
    container.appendChild(v);
    player.init(v);

    // Resume from 45s, but the resume seek only runs on loadedmetadata — which we
    // never dispatch here, so currentTime stays 0 (the race window).
    player.play(0, { ...CATCHUP, resumeSecs: 45 });
    expect(v.currentTime).toBe(0);

    player.suspend();
    player.resume();
    // The requested 45s must survive — not collapse to 0 from the un-advanced element.
    const p = player as unknown as { pendingResumeSecs: number };
    expect(p.pendingResumeSecs).toBe(45);
  });

  it('does not write zero-position progress after suspend recreates the element', () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    const v = document.createElement('video');
    Object.defineProperty(v, 'duration', { value: 120, configurable: true });
    Object.defineProperty(v, 'paused', { get: () => false, configurable: true });
    container.appendChild(v);
    player.init(v);

    player.play(0, CATCHUP);
    v.currentTime = 55;
    player.suspend();
    setCatchupProgress().mockClear(); // ignore the suspend save

    // resume() calls play() with a fresh element (currentTime=0); that must not overwrite.
    player.resume();
    expect(setCatchupProgress()).not.toHaveBeenCalled();

    // The fresh element's first timeupdate should also be silent (checkpoint timer reset).
    const freshEl = (player as unknown as { videoEl: HTMLVideoElement }).videoEl;
    freshEl.dispatchEvent(new Event('timeupdate'));
    expect(setCatchupProgress()).not.toHaveBeenCalled();
  });

  it('does not save catch-up progress when channel has no catchupSource', () => {
    playlistMock.getByIndex.mockReturnValue(CHANNEL_NO_CATCHUP);
    player.play(0, CATCHUP);
    video.currentTime = 60;
    setCatchupProgress().mockClear();
    player.handleAction('pause');
    expect(setCatchupProgress()).not.toHaveBeenCalled();

    // Also no write on seeked
    video.dispatchEvent(new Event('seeked'));
    expect(setCatchupProgress()).not.toHaveBeenCalled();

    // Also no write on back
    player.handleAction('back');
    expect(setCatchupProgress()).not.toHaveBeenCalled();
  });
});

describe('Player subtitle-offset overlay', () => {
  it('opens, routes actions, and closes without throwing', () => {
    document.body.innerHTML = '<div id="pc"></div><div id="subtitle-offset" class="hidden"></div>';
    const p = new Player(document.getElementById('pc') as HTMLElement, vi.fn());
    p.init(fakeVideo(0));
    (p as unknown as { currentChannel: unknown }).currentChannel = { ...CHANNEL };
    p.openSubtitleOffset();
    const offset = document.getElementById('subtitle-offset')!;
    expect(offset.classList.contains('hidden')).toBe(false);
    // The overlay owns its keys while open, ahead of the player view.
    expect(Focus.owner()?.id).toBe('player.subtitle_offset');
    expect(Focus.owner()?.handle('right')).toBe(true);
    expect(Focus.owner()?.handle('back')).toBe(true);
    expect(offset.classList.contains('hidden')).toBe(true);
    expect(Focus.owner()).toBeNull();
  });
});

describe('Player channel number entry', () => {
  beforeEach(() => {
    playlistMock.channels = [CHANNEL, CHANNEL_NO_CATCHUP, XTREAM_CHANNEL];
  });
  afterEach(() => {
    playlistMock.channels = [];
  });

  it('jumps to the 1-based channel number the digits spelled out', () => {
    const play = vi.spyOn(player, 'play').mockImplementation(() => {});

    player.handleAction('number', { number: 2 });

    expect(play).toHaveBeenCalledWith(1, undefined, null);
  });

  it('ignores a number outside the channel list instead of switching', () => {
    const play = vi.spyOn(player, 'play').mockImplementation(() => {});

    player.handleAction('number', { number: 0 });
    player.handleAction('number', { number: 4 });

    expect(play).not.toHaveBeenCalled();
  });

  it('ignores channel numbers during VOD playback', () => {
    const play = vi.spyOn(player, 'play').mockImplementation(() => {});
    (player as unknown as { vod: unknown }).vod = { title: 'Movie' };

    player.handleAction('number', { number: 2 });

    expect(play).not.toHaveBeenCalled();
  });
});

describe('Player channel_up/channel_down view scope', () => {
  // Global order deliberately interleaves a non-favorite (OTHER) between two
  // favorites — exactly the real-world layout that made channel_up from
  // Favorites land on a non-favorite channel before this fix.
  const FAV_A = { id: 'fa', name: 'FavA', logo: '', group: '', url: 'http://host/fa', extras: null, playlistIds: [], catchupDays: 0 };
  const OTHER = { id: 'ox', name: 'Other', logo: '', group: '', url: 'http://host/ox', extras: null, playlistIds: [], catchupDays: 0 };
  const FAV_B = { id: 'fb', name: 'FavB', logo: '', group: '', url: 'http://host/fb', extras: null, playlistIds: [], catchupDays: 0 };
  const FAV_C = { id: 'fc', name: 'FavC', logo: '', group: '', url: 'http://host/fc', extras: null, playlistIds: [], catchupDays: 0 };
  const GLOBAL = [FAV_A, OTHER, FAV_B, FAV_C];
  let favorites: (typeof FAV_A)[];

  beforeEach(() => {
    favorites = [FAV_A, FAV_B, FAV_C];
    playlistMock.channels = GLOBAL;
    playlistMock.getByIndex.mockImplementation((i: number) => GLOBAL[i] ?? null);
    playlistMock.indexOf.mockImplementation((ch: unknown) => GLOBAL.indexOf(ch as never));
    playlistMock.getByGroup.mockImplementation(() => favorites);
    // These tests exercise scoped stepping, which only applies when the
    // user opted into it — settings.channelCycleMode: 'active'.
    vi.mocked(StorageService.getChannelCycleMode).mockReturnValue('active');
  });
  afterEach(() => {
    playlistMock.channels = [];
    vi.mocked(StorageService.getChannelCycleMode).mockReturnValue('global');
  });

  it('steps within the launch scope, skipping channels outside it', () => {
    player.play(0, undefined, { group: 'builtin:favorites' }); // FAV_A
    player.channelUp();
    expect(player.getCurrentChannel()).toBe(FAV_B); // not OTHER, which sits between them globally
    player.channelUp();
    expect(player.getCurrentChannel()).toBe(FAV_C);
  });

  it('passes over parental-locked channels in both directions', () => {
    vi.mocked(StorageService.getChannelCycleMode).mockReturnValue('global');
    const decision = vi.spyOn(ParentalControlService, 'decision').mockImplementation(request =>
      request.target.kind === 'live-channel' && request.target.channelKey === channelKey(OTHER as never)
        ? { allowed: false, concealed: false, reason: 'item' }
        : { allowed: true });
    const enabled = vi.spyOn(ParentalControlService, 'enabled', 'get').mockReturnValue(true);
    try {
      player.play(0); // FAV_A
      player.channelUp();
      expect(player.getCurrentChannel()).toBe(FAV_B);
      player.channelDown();
      expect(player.getCurrentChannel()).toBe(FAV_A);
    } finally {
      decision.mockRestore();
      enabled.mockRestore();
    }
  });

  it('wraps at the end of the scope instead of spilling into the full list', () => {
    player.play(0, undefined, { group: 'builtin:favorites' }); // FAV_A
    player.channelUp(); // -> FAV_B
    player.channelUp(); // -> FAV_C
    player.channelUp(); // wraps
    expect(player.getCurrentChannel()).toBe(FAV_A);
  });

  it('wraps backward the same way with channelDown', () => {
    player.play(0, undefined, { group: 'builtin:favorites' }); // FAV_A
    player.channelDown();
    expect(player.getCurrentChannel()).toBe(FAV_C); // wraps to the scope's last entry
  });

  it('picks up a live change to the scope on the very next press', () => {
    player.play(0, undefined, { group: 'builtin:favorites' }); // FAV_A
    favorites = [FAV_A, FAV_C]; // FAV_B unfavorited mid-playback
    player.channelUp();
    expect(player.getCurrentChannel()).toBe(FAV_C);
  });

  it('falls back to the global list when the playing channel drops out of scope', () => {
    player.play(0, undefined, { group: 'builtin:favorites' }); // FAV_A, global index 0
    favorites = [FAV_B, FAV_C]; // FAV_A itself unfavorited while it's still playing
    player.channelUp();
    // FAV_A is gone from the scope — resume plain global stepping from its
    // global index (0) instead of a remembered slot in the stale scope.
    expect(player.getCurrentChannel()).toBe(OTHER);
  });

  it('falls back to the global list when the scope becomes empty', () => {
    player.play(0, undefined, { group: 'builtin:favorites' }); // FAV_A
    favorites = []; // the whole group emptied out mid-playback
    player.channelUp();
    expect(player.getCurrentChannel()).toBe(OTHER); // global neighbor of FAV_A
  });

  it('stays on global stepping for a scope it already fell back out of', () => {
    player.play(0, undefined, { group: 'builtin:favorites' }); // FAV_A
    favorites = [FAV_B, FAV_C]; // FAV_A drops out
    player.channelUp(); // falls back to global -> OTHER, and clears the scope
    player.channelUp(); // now plain global stepping from OTHER
    expect(player.getCurrentChannel()).toBe(FAV_B);
  });

  it('keeps a scope across internal channelUp/channelDown replays', () => {
    player.play(0, undefined, { group: 'builtin:favorites' }); // FAV_A
    player.channelUp(); // -> FAV_B, via the internal 2-arg play() call
    player.channelUp(); // still scoped -> FAV_C, not the global next (FAV_C anyway, but via scope math)
    expect(player.getCurrentChannel()).toBe(FAV_C);
  });

  it('has no scope when launched without one — channel_up cycles the full list', () => {
    player.play(0); // no scope passed at all
    player.channelUp();
    expect(player.getCurrentChannel()).toBe(OTHER); // the full-list neighbor, not a favorite
  });

  it('a global number jump mid-scope clears the scope for the next channel_up', () => {
    player.play(0, undefined, { group: 'builtin:favorites' }); // FAV_A
    player.handleAction('number', { number: 2 }); // jump to global index 1 = OTHER
    expect(player.getCurrentChannel()).toBe(OTHER);
    player.channelUp();
    expect(player.getCurrentChannel()).toBe(FAV_B); // global neighbor of OTHER, not scoped
  });

  it('keeps the OSD channel number global even while scoped to Favorites', () => {
    player.play(0, undefined, { group: 'builtin:favorites' }); // FAV_A, global index 0
    player.channelUp(); // -> FAV_B, global index 2
    expect(player.getCurrentIndex()).toBe(2);
  });

  it('ignores an active launch scope when settings.channelCycleMode is global (the default)', () => {
    vi.mocked(StorageService.getChannelCycleMode).mockReturnValue('global');
    player.play(0, undefined, { group: 'builtin:favorites' }); // FAV_A, scope tracked either way
    player.channelUp();
    expect(player.getCurrentChannel()).toBe(OTHER); // full-list neighbor, not FAV_B
  });
});
