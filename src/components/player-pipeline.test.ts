// @vitest-environment jsdom

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { LegacyAbortController } from '../test/legacy-fetch';
import { faultFetch } from '../test/fault-fetch';
import type { Fault } from '../test/fault-plan';
import { CONFIG } from '../config';
import type { PlayerPipelineOptions } from './player-pipeline';
import { PlayerPipeline } from './player-pipeline';

type HlsListener = (event: string, data?: {
  fatal?: boolean;
  type?: string;
  details?: string;
}) => void;

class FakeLoader {}

class FakeHls {
  static readonly Events = {
    AUDIO_TRACKS_UPDATED: 'audio',
    AUDIO_TRACK_SWITCHED: 'audio-switched',
    SUBTITLE_TRACKS_UPDATED: 'subtitle',
    MANIFEST_PARSED: 'manifest',
    FRAG_BUFFERED: 'fragment',
    ERROR: 'error',
  };
  static readonly ErrorTypes = {
    NETWORK_ERROR: 'network',
    MEDIA_ERROR: 'media',
  };
  static readonly DefaultConfig = { loader: FakeLoader };
  static readonly instances: FakeHls[] = [];
  static isSupported = vi.fn(() => true);

  readonly listeners = new Map<string, HlsListener>();
  readonly destroy = vi.fn();
  readonly loadSource = vi.fn();
  readonly attachMedia = vi.fn();
  readonly startLoad = vi.fn();
  readonly recoverMediaError = vi.fn();
  audioTracks = [
    { name: 'Track 1', lang: 'l1', default: true, channels: '2' },
    { name: 'Track 2', lang: 'l2', channels: '6' },
  ];
  subtitleTracks = [
    { name: 'Track 1', lang: 'l1', default: true },
    { name: 'Track 2', lang: 'l2', forced: true },
  ];
  audioTrack = 1;
  subtitleTrack = 0;
  subtitleDisplay = true;
  levels: Array<{
    width: number; height: number; maxBitrate: number; averageBitrate: number;
    videoCodec: string; attrs: Record<string, string>;
  }> = [];
  startLevel = -1;
  autoLevelCapping = -1;
  removeLevel(index: number): void {
    this.levels.splice(index, 1);
  }
  loadLevel = -1;
  loadLevelObj = {
    videoCodec: 'avc1.640028',
    audioCodec: 'mp4a.40.2',
    videoRange: 'PQ',
    frameRate: 30,
  };

  constructor(readonly config: Record<string, unknown>) {
    FakeHls.instances.push(this);
  }

  on(event: string, listener: HlsListener): void {
    this.listeners.set(event, listener);
  }

  emit(event: string, data?: Parameters<HlsListener>[1]): void {
    this.listeners.get(event)?.(event, data);
  }
}

class FakeMpegtsPlayer {
  readonly attachMediaElement = vi.fn();
  readonly load = vi.fn();
  readonly play = vi.fn();
  readonly on = vi.fn();
  readonly destroy = vi.fn();
}

const fakeMpegts = {
  Events: { ERROR: 'error' },
  isSupported: vi.fn(() => true),
  createPlayer: vi.fn(() => new FakeMpegtsPlayer()),
};

class FakeShakaPlayer {
  static readonly instances: FakeShakaPlayer[] = [];
  static pendingAttach: Promise<void> | null = null;

  readonly attach = vi.fn(() => FakeShakaPlayer.pendingAttach ?? Promise.resolve());
  readonly configure = vi.fn((_config: Record<string, unknown>) => true);
  readonly selectVariantTrack = vi.fn();
  readonly destroy = vi.fn().mockResolvedValue(undefined);
  readonly load = vi.fn().mockResolvedValue(undefined);
  readonly requestFilters: Array<
    (type: number, request: { headers: Record<string, string> }) => void
  > = [];
  readonly selectAudioTrack = vi.fn((track: typeof this.audioTracks[number]) => {
    for (const candidate of this.audioTracks) candidate.active = candidate === track;
    this.emit('variantchanged');
  });
  readonly selectTextTrack = vi.fn((track?: typeof this.textTracks[number] | null) => {
    for (const candidate of this.textTracks) candidate.active = candidate === track;
    this.emit('textchanged');
  });
  readonly listeners = new Map<string, (event: Event) => void>();
  audioTracks = [
    {
      active: false, channelsCount: 2, codecs: 'mp4a.40.2',
      label: 'Track 1', language: 'l1', primary: true,
    },
    {
      active: true, channelsCount: 6, codecs: 'ec-3',
      label: null, language: 'l2', primary: false,
    },
  ];
  textTracks = [
    {
      active: true, forced: false, label: 'Track 1',
      language: 'l1', primary: true,
    },
    {
      active: false, forced: true, label: null,
      language: 'l2', primary: false,
    },
  ];
  variantTracks = [
    {
      active: true,
      audioCodec: 'ec-3',
      channelsCount: 6,
      frameRate: 24,
      hdr: 'PQ',
      videoCodec: 'hvc1.2.4.L120.90',
    },
  ];

  constructor() {
    FakeShakaPlayer.instances.push(this);
  }

  addEventListener(event: string, listener: (event: Event) => void): void {
    this.listeners.set(event, listener);
  }

  emit(event: string, detail?: unknown): void {
    this.listeners.get(event)?.(new CustomEvent(event, { detail }));
  }

  getAudioTracks(): typeof this.audioTracks {
    return this.audioTracks;
  }

  getTextTracks(): typeof this.textTracks {
    return this.textTracks;
  }

  getVariantTracks(): typeof this.variantTracks {
    return this.variantTracks;
  }

  getNetworkingEngine(): {
    registerRequestFilter: (
      filter: (type: number, request: { headers: Record<string, string> }) => void,
    ) => void;
  } {
    return {
      registerRequestFilter: filter => {
        this.requestFilters.push(filter);
      },
    };
  }

}

const fakeShaka = {
  Player: FakeShakaPlayer,
  net: { NetworkingEngine: { RequestType: { LICENSE: 2 } } },
  util: {
    Error: {
      Severity: { CRITICAL: 2, RECOVERABLE: 1 },
      Category: { DRM: 6 },
      Code: {
        BAD_HTTP_STATUS: 1001,
        LICENSE_REQUEST_FAILED: 6007,
        LICENSE_RESPONSE_REJECTED: 6008,
      },
    },
  },
};

function lastShakaPlayer(): FakeShakaPlayer | undefined {
  return FakeShakaPlayer.instances[FakeShakaPlayer.instances.length - 1];
}

function callbacks(overrides: Partial<PlayerPipelineOptions> = {}): PlayerPipelineOptions {
  return {
    playbackLabel: token => `load=${String(token)}`,
    mediaState: () => '',
    isCatchup: () => false,
    headerPlayback: () => 'luna',
    qualityRule: () => ({ kind: 'auto' }),
    onError: vi.fn(),
    onAudioTracksUpdated: vi.fn(),
    onSubtitleTracksUpdated: vi.fn(),
    onPlaybackPathChange: vi.fn(),
    onManifest: vi.fn(),
    ...overrides,
  };
}

function videoElement(): HTMLVideoElement {
  const video = document.createElement('video');
  vi.spyOn(video, 'play').mockResolvedValue();
  return video;
}

function contentTypeResponse(contentType: string): Response {
  return new Response('', { headers: { 'content-type': contentType } });
}

function installPreviewGlobals(): void {
  vi.stubGlobal('__Hls', FakeHls);
  vi.stubGlobal('__mpegts', fakeMpegts);
  vi.stubGlobal('__shaka', fakeShaka);
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  FakeShakaPlayer.instances.length = 0;
  FakeShakaPlayer.pendingAttach = null;
  FakeHls.instances.length = 0;
  FakeHls.isSupported.mockClear();
  fakeMpegts.isSupported.mockClear();
  fakeMpegts.createPlayer.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('PlayerPipeline desktop routing', () => {
  it('routes detected direct video to the media element', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(contentTypeResponse('video/mp4')));
    const pipeline = new PlayerPipeline(callbacks());
    const video = videoElement();
    pipeline.setVideoElement(video);

    pipeline.load('http://host/a', null);
    await settle();

    expect(video.src).toBe('http://host/a');
    expect(video.play).toHaveBeenCalledOnce();
    expect(pipeline.isMseActive()).toBe(false);
  });

  it('routes detected HLS through hls.js', async () => {
    installPreviewGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      contentTypeResponse('application/vnd.apple.mpegurl'),
    ));
    const pipeline = new PlayerPipeline(callbacks());
    const video = videoElement();
    pipeline.setVideoElement(video);

    pipeline.load('http://host/a', { 'http-user-agent': 'Agent 1' });
    await settle();

    const hls = FakeHls.instances[0];
    expect(hls.loadSource).toHaveBeenCalledWith('http://host/a');
    expect(hls.attachMedia).toHaveBeenCalledWith(video);
    expect(hls.config).toMatchObject({
      maxBufferLength: CONFIG.PLAYER.BUFFER_LENGTH,
      enableWorker: false,
    });
    expect(hls.config.xhrSetup).toBeTypeOf('function');
    expect(pipeline.isMseActive()).toBe(true);
  });

  it.each([
    [{ kind: 'max', height: 720 } as const, 2, -1, -1],
    [{ kind: 'tier', height: 480, bandwidth: 1500000 } as const, -1, 1, 1],
  ])('picks hls.js levels for %o before it loads any', async (rule, capping, manual, start) => {
    installPreviewGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      contentTypeResponse('application/vnd.apple.mpegurl'),
    ));
    const pipeline = new PlayerPipeline(callbacks({ qualityRule: () => rule }));
    pipeline.setVideoElement(videoElement());

    pipeline.load('http://host/a', null);
    await settle();
    const hls = FakeHls.instances[FakeHls.instances.length - 1];
    expect(hls.config.autoStartLoad).toBe(false);
    // Before hls.js parses its levels, the variants are unknown, not none.
    expect(pipeline.engineQualityTiers()).toBeNull();
    hls.levels = [[240, 600000, 400000], [480, 1500000, 1000000], [720, 3000000, 2000000], [1080, 6000000, 4000000]]
      .map(([height, maxBitrate, average]) => ({
        width: height * 16 / 9, height, maxBitrate, videoCodec: 'avc1.640028',
        // averageBitrate drifts with the measured rate; the attribute does not.
        averageBitrate: maxBitrate * 2, attrs: { 'AVERAGE-BANDWIDTH': String(average) },
      }));
    hls.emit('manifest');

    expect(hls.autoLevelCapping).toBe(capping);
    expect(hls.loadLevel).toBe(manual);
    expect(hls.startLevel).toBe(start);
    expect(hls.startLoad).toHaveBeenCalledOnce();
    expect(pipeline.engineQualityTiers()).toHaveLength(4);
  });

  it.each([
    { kind: 'tier', height: 1088, bandwidth: 6000000 } as const,
    { kind: 'max', height: 720 } as const,
  ])('pins the cheapest hls.js level despite height order for %o', async rule => {
    installPreviewGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(contentTypeResponse('application/vnd.apple.mpegurl')));
    const pipeline = new PlayerPipeline(callbacks({
      qualityRule: () => rule,
    }));
    pipeline.setVideoElement(videoElement());
    pipeline.load('http://host/a', null);
    await settle();
    const hls = FakeHls.instances[FakeHls.instances.length - 1];
    hls.levels = [[2560, 1068, 8000000], [1920, 1088, 6000000]]
      .map(([width, height, maxBitrate]) => ({
        width, height, maxBitrate, averageBitrate: maxBitrate, videoCodec: 'avc1.640028', attrs: {},
      }));
    hls.emit('manifest');
    expect(hls.startLevel).toBe(1);
    expect(hls.loadLevel).toBe(1);
  });

  it('keeps both equal-rate HLS pictures and pins the selected width', async () => {
    installPreviewGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(contentTypeResponse('application/vnd.apple.mpegurl')));
    const pipeline = new PlayerPipeline(callbacks({
      qualityRule: () => ({ kind: 'tier', width: 2560, height: 1080, bandwidth: 4000000 }),
    }));
    pipeline.setVideoElement(videoElement());
    pipeline.load('http://host/a', null);
    await settle();
    const hls = FakeHls.instances[FakeHls.instances.length - 1];
    hls.levels = [1920, 2560].map(width => ({
      width, height: 1080, maxBitrate: 4000000, averageBitrate: 4000000, videoCodec: 'avc1.640028', attrs: {},
    }));
    hls.emit('manifest');
    expect(pipeline.engineQualityTiers()?.map(tier => tier.width)).toEqual([1920, 2560]);
    expect(hls.loadLevel).toBe(1);
  });

  it('keeps HLS levels with equal peaks but distinct declared averages', async () => {
    installPreviewGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(contentTypeResponse('application/vnd.apple.mpegurl')));
    const pipeline = new PlayerPipeline(callbacks({
      qualityRule: () => ({ kind: 'tier', width: 1280, height: 720, bandwidth: 2400000 }),
    }));
    pipeline.setVideoElement(videoElement());
    pipeline.load('http://host/a', null);
    await settle();
    const hls = FakeHls.instances[FakeHls.instances.length - 1];
    hls.levels = [1800000, 2400000].map(averageBitrate => ({
      width: 1280, height: 720, maxBitrate: 3000000, averageBitrate, videoCodec: 'avc1.640028',
      attrs: { 'AVERAGE-BANDWIDTH': String(averageBitrate) },
    }));
    hls.emit('manifest');
    expect(pipeline.engineQualityTiers()).toHaveLength(2);
    expect(hls.loadLevel).toBe(1);
  });

  it('does not let a cropped 1440p level through a 1080p hls.js cap', async () => {
    installPreviewGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(contentTypeResponse('application/vnd.apple.mpegurl')));
    const pipeline = new PlayerPipeline(callbacks({ qualityRule: () => ({ kind: 'max', height: 1080 }) }));
    pipeline.setVideoElement(videoElement());
    pipeline.load('http://host/a', null);
    await settle();
    const hls = FakeHls.instances[FakeHls.instances.length - 1];
    hls.levels = [[1280, 720, 3000000], [2560, 1068, 8000000], [1920, 1088, 6000000]]
      .map(([width, height, maxBitrate]) => ({
        width, height, maxBitrate, averageBitrate: maxBitrate, videoCodec: 'avc1.640028', attrs: {},
      }));
    hls.emit('manifest');
    expect(hls.levels.map(level => level.width)).toEqual([1280, 1920]);
    expect(hls.loadLevel).toBe(-1);
    expect(pipeline.engineQualityTiers()?.map(tier => tier.width)).toEqual([1280, 1920, 2560]);
  });

  it.each([
    ['video/mp2t', 'mpegts'],
    ['video/x-flv', 'flv'],
  ])('routes detected %s through mpegts.js as %s', async (contentType, type) => {
    installPreviewGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(contentTypeResponse(contentType)));
    const pipeline = new PlayerPipeline(callbacks());
    const video = videoElement();
    pipeline.setVideoElement(video);

    pipeline.load('http://host/a', null);
    await settle();

    expect(fakeMpegts.createPlayer).toHaveBeenCalledWith({
      type,
      isLive: true,
      url: 'http://host/a',
    });
    const player = fakeMpegts.createPlayer.mock.results[0].value;
    expect(player.attachMediaElement).toHaveBeenCalledWith(video);
    expect(player.load).toHaveBeenCalledOnce();
    expect(player.play).toHaveBeenCalledOnce();
  });

  it('ignores a stale content-type result after a newer load', async () => {
    let resolveFirst: ((response: Response) => void) | undefined;
    const first = new Promise<Response>(resolve => { resolveFirst = resolve; });
    vi.stubGlobal('fetch', vi.fn()
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce(contentTypeResponse('video/mp4')));
    const pipeline = new PlayerPipeline(callbacks());
    const video = videoElement();
    pipeline.setVideoElement(video);

    pipeline.load('http://host/a', null);
    pipeline.load('http://host/b', null);
    await settle();
    expect(video.src).toBe('http://host/b');

    resolveFirst?.(contentTypeResponse('video/mp4'));
    await settle();
    expect(video.src).toBe('http://host/b');
    expect(video.play).toHaveBeenCalledOnce();
  });
});

describe('PlayerPipeline desktop Local proxy', () => {
  const TOKEN = 'a'.repeat(32);
  const PROXIED = `http://127.0.0.1:1/p/${TOKEN}/http/host/a.m3u8`;
  const CONTROL = `http://127.0.0.1:${String(CONFIG.PLAYER.DEV_PROXY_PORT)}`;

  function logLines(): string[] {
    const lines: string[] = [];
    const record = (...args: unknown[]) => { lines.push(args.join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(record);
    vi.spyOn(console, 'warn').mockImplementation(record);
    return lines;
  }

  it('opens a session on the standalone service and plays its URL through hls.js', async () => {
    installPreviewGlobals();
    const lines = logLines();
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === `${CONTROL}/open`) {
        return new Response(JSON.stringify({ returnValue: true, url: PROXIED, token: TOKEN }));
      }
      if (url === `${CONTROL}/close`) return new Response('{}');
      return contentTypeResponse('application/vnd.apple.mpegurl');
    });
    vi.stubGlobal('fetch', fetchMock);
    const pipeline = new PlayerPipeline(callbacks({ headerPlayback: () => 'proxy' }));
    pipeline.setVideoElement(videoElement());

    pipeline.load('http://host/a.m3u8', null, { headers: { Referer: 'http://host/' } });

    await vi.waitFor(() => expect(FakeHls.instances[0]?.loadSource).toHaveBeenCalledWith(PROXIED));
    const open = fetchMock.mock.calls.find(call => call[0] === `${CONTROL}/open`)!;
    expect(JSON.parse(String(open[1]?.body))).toMatchObject({
      url: 'http://host/a.m3u8',
      headers: { Referer: 'http://host/' },
    });
    expect(lines.join('\n')).toMatch(/event=playback\.proxy\.opened load=1 format=hls elapsedMs=\d+/);
    expect(lines.join('\n')).toContain('event=playback.path.hls load=1 via=proxy reason=probe');

    pipeline.destroy();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`${CONTROL}/close`, expect.objectContaining({
      body: JSON.stringify({ token: TOKEN }),
    })));
  });

  it('fails a Referer channel when the standalone service is unreachable, rather than play it without the header', async () => {
    installPreviewGlobals();
    const lines = logLines();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.indexOf(CONTROL) === 0) throw new TypeError('Failed to fetch');
      return contentTypeResponse('application/vnd.apple.mpegurl');
    }));
    const cb = callbacks({ headerPlayback: () => 'proxy' });
    const pipeline = new PlayerPipeline(cb);
    pipeline.setVideoElement(videoElement());

    pipeline.load('http://host/a.m3u8', null, { headers: { Referer: 'http://host/' } });

    await vi.waitFor(() => expect(cb.onError).toHaveBeenCalledOnce());
    expect(FakeHls.instances).toHaveLength(0);
    expect(lines.join('\n')).toContain('event=playback.proxy.failed load=1 reason=unavailable fallback=none');
    expect(cb.onError).toHaveBeenCalledWith('unsupported');
    expect(lines.join('\n')).toContain('event=playback.chain.stopped load=1 step=proxy next=none reason=unavailable');
  });

  it('does not hand a proxied stream that reached its server to the element without headers', async () => {
    installPreviewGlobals();
    const lines = logLines();
    let lastStatus = 200;
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === `${CONTROL}/open`) {
        return new Response(JSON.stringify({ returnValue: true, url: PROXIED, token: TOKEN }));
      }
      if (url === `${CONTROL}/touch`) {
        return new Response(JSON.stringify({
          returnValue: true, alive: true, lastStatus, manifestStatus: lastStatus, cookies: {},
        }));
      }
      if (url === `${CONTROL}/close`) return new Response('{}');
      return contentTypeResponse('application/vnd.apple.mpegurl');
    });
    vi.stubGlobal('fetch', fetchMock);
    const cb = callbacks({ headerPlayback: () => 'proxy' });
    const pipeline = new PlayerPipeline(cb);
    pipeline.setVideoElement(videoElement());

    // A user:password URL has no header the element lacks, so the element stays a last step.
    pipeline.load('http://u1:p1@host/a.m3u8', null);
    await vi.waitFor(() => expect(FakeHls.instances[0]?.loadSource).toHaveBeenCalledWith(PROXIED));
    expect(pipeline.escalate()).toBe(true);

    await vi.waitFor(() => expect(cb.onError).toHaveBeenCalledOnce());
    expect(FakeHls.instances).toHaveLength(1);
    expect(lines.join('\n')).toContain('event=playback.chain.stopped load=1 step=proxy next=video last=200');

    // A proxy the server refused still leaves the element its turn.
    lastStatus = 403;
    pipeline.load('http://u1:p1@host/b.m3u8', null);
    await vi.waitFor(() => expect(FakeHls.instances[1]?.loadSource).toHaveBeenCalledWith(PROXIED));
    expect(pipeline.escalate()).toBe(true);
    await vi.waitFor(() => expect(lines.join('\n')).toContain('event=playback.chain.escalated load=2 from=proxy to=video'));
  });

  it('settles a second escalation during the upstream check once', async () => {
    installPreviewGlobals();
    const lines = logLines();
    const touched = deferred();
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === `${CONTROL}/open`) {
        return new Response(JSON.stringify({ returnValue: true, url: PROXIED, token: TOKEN }));
      }
      if (url === `${CONTROL}/touch`) {
        await touched.promise;
        return new Response(JSON.stringify({
          returnValue: true, alive: true, lastStatus: 200, manifestStatus: 200, cookies: {},
        }));
      }
      if (url === `${CONTROL}/close`) return new Response('{}');
      return contentTypeResponse('application/vnd.apple.mpegurl');
    });
    vi.stubGlobal('fetch', fetchMock);
    const cb = callbacks({ headerPlayback: () => 'proxy' });
    const pipeline = new PlayerPipeline(cb);
    pipeline.setVideoElement(videoElement());

    pipeline.load('http://u1:p1@host/a.m3u8', null);
    await vi.waitFor(() => expect(FakeHls.instances[0]?.loadSource).toHaveBeenCalledWith(PROXIED));
    expect(pipeline.escalate()).toBe(true);
    expect(pipeline.escalate()).toBe(true);
    await vi.waitFor(() => expect(lines.join('\n')).toContain('event=playback.chain.escalated load=1 from=proxy to=video'));

    touched.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cb.onError).not.toHaveBeenCalled();
    expect(lines.join('\n')).not.toContain('event=playback.chain.stopped');
  });

  it('counts an escalation to the proxy as pending while the old engine tears down', async () => {
    installPreviewGlobals();
    logLines();
    const opened = deferred();
    const fetchMock = vi.fn(async (url: string) => {
      if (url === `${CONTROL}/open`) {
        await opened.promise;
        return new Response(JSON.stringify({ returnValue: true, url: PROXIED, token: TOKEN }));
      }
      if (url.indexOf(CONTROL) === 0) return new Response('{}');
      return contentTypeResponse('application/dash+xml');
    });
    vi.stubGlobal('fetch', fetchMock);
    const pipeline = new PlayerPipeline(callbacks({ headerPlayback: () => 'proxy' }));
    pipeline.setVideoElement(videoElement());
    pipeline.load('http://host/a', null, { headers: { 'User-Agent': 'ua1' } });
    await vi.waitFor(() => expect(lastShakaPlayer()).toBeDefined());
    const teardown = deferred();
    lastShakaPlayer()!.destroy.mockReturnValue(teardown.promise);

    expect(pipeline.escalate()).toBe(true);
    expect(pipeline.isProxyPending()).toBe(true);

    teardown.resolve();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`${CONTROL}/open`, expect.anything()));
    expect(pipeline.isProxyPending()).toBe(true);
    opened.resolve();
    await vi.waitFor(() => expect(pipeline.isProxyPending()).toBe(false));
  });
});

describe('PlayerPipeline loader lifecycle', () => {
  it('ignores a content-type result that arrives after destroy', async () => {
    let resolveProbe: ((response: Response) => void) | undefined;
    const probe = new Promise<Response>(resolve => { resolveProbe = resolve; });
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(probe));
    const pipeline = new PlayerPipeline(callbacks());
    const video = videoElement();
    pipeline.setVideoElement(video);

    pipeline.load('http://host/a', null);
    pipeline.destroy();
    resolveProbe?.(contentTypeResponse('video/mp4'));
    await settle();

    expect(video.getAttribute('src')).toBeNull();
    expect(video.play).not.toHaveBeenCalled();
  });

  it('destroy tears down active HLS and mpegts resources', async () => {
    installPreviewGlobals();
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(contentTypeResponse('application/vnd.apple.mpegurl'))
      .mockResolvedValueOnce(contentTypeResponse('video/mp2t')));
    const hlsPipeline = new PlayerPipeline(callbacks());
    hlsPipeline.setVideoElement(videoElement());
    hlsPipeline.load('http://host/a', null);
    await settle();
    const hls = FakeHls.instances[0];

    const tsPipeline = new PlayerPipeline(callbacks());
    tsPipeline.setVideoElement(videoElement());
    tsPipeline.load('http://host/b', null);
    await settle();
    const player = fakeMpegts.createPlayer.mock.results[0].value;

    hlsPipeline.destroy();
    tsPipeline.destroy();

    expect(hls.destroy).toHaveBeenCalledOnce();
    expect(player.destroy).toHaveBeenCalledOnce();
    expect(hlsPipeline.isMseActive()).toBe(false);
  });

  it('destroy aborts manifest work', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: string, opts: RequestInit) => {
      signal = opts.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')));
      });
    }));
    const pipeline = new PlayerPipeline(callbacks());
    const internals = pipeline as unknown as {
      loadManifest(url: string, seq: number, loadToken: number): Promise<void>;
    };

    const pending = internals.loadManifest('http://host/a', 0, 1);
    await settle();
    pipeline.destroy();

    expect(signal?.aborted).toBe(true);
    await pending;
  });
});

describe('PlayerPipeline HLS integration', () => {
  it('forwards track updates and performs bounded fatal recovery', async () => {
    installPreviewGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(contentTypeResponse(
      'application/vnd.apple.mpegurl',
    )));
    const opts = callbacks();
    const pipeline = new PlayerPipeline(opts);
    pipeline.setVideoElement(videoElement());
    pipeline.load('http://host/a', null);
    await settle();
    const hls = FakeHls.instances[0];

    hls.emit(FakeHls.Events.AUDIO_TRACKS_UPDATED);
    hls.emit(FakeHls.Events.SUBTITLE_TRACKS_UPDATED);
    hls.emit(FakeHls.Events.ERROR, {
      fatal: true,
      type: FakeHls.ErrorTypes.NETWORK_ERROR,
      details: 'network',
    });
    hls.emit(FakeHls.Events.ERROR, {
      fatal: true,
      type: FakeHls.ErrorTypes.MEDIA_ERROR,
      details: 'media',
    });
    expect(opts.onAudioTracksUpdated).toHaveBeenCalledOnce();
    expect(opts.onSubtitleTracksUpdated).toHaveBeenCalledOnce();
    expect(hls.startLoad).toHaveBeenCalledOnce();
    expect(hls.recoverMediaError).toHaveBeenCalledOnce();

    hls.emit(FakeHls.Events.FRAG_BUFFERED);
    for (let i = 0; i < CONFIG.PLAYER.HLS_MAX_RECOVERIES; i++) {
      hls.emit(FakeHls.Events.ERROR, {
        fatal: true,
        type: FakeHls.ErrorTypes.NETWORK_ERROR,
        details: 'network',
      });
    }
    expect(hls.startLoad).toHaveBeenCalledTimes(1 + CONFIG.PLAYER.HLS_MAX_RECOVERIES);
    expect(opts.onError).not.toHaveBeenCalled();

    hls.emit(FakeHls.Events.ERROR, {
      fatal: true,
      type: FakeHls.ErrorTypes.NETWORK_ERROR,
      details: 'network',
    });
    expect(opts.onError).toHaveBeenCalledOnce();
  });

  it('exposes HLS track controls and a stream-info snapshot', async () => {
    installPreviewGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(contentTypeResponse(
      'application/vnd.apple.mpegurl',
    )));
    const changed = vi.fn<() => void>();
    const opts = callbacks({ onStreamInfoChanged: changed });
    const pipeline = new PlayerPipeline(opts);
    pipeline.setVideoElement(videoElement());
    pipeline.load('http://host/a', null);
    await settle();
    const hls = FakeHls.instances[0];

    expect(pipeline.mseAudioOptions()).toEqual([
      { index: 0, name: 'Track 1', lang: 'l1', isDefault: true, active: false },
      { index: 1, name: 'Track 2', lang: 'l2', isDefault: false, active: true },
    ]);
    expect(pipeline.setMseAudioTrack(0)).toBe(true);
    expect(hls.audioTrack).toBe(0);
    hls.emit(FakeHls.Events.AUDIO_TRACK_SWITCHED);
    expect(changed).toHaveBeenCalledOnce();
    expect(opts.onAudioTracksUpdated).not.toHaveBeenCalled();
    expect(pipeline.setMseAudioTrack(9)).toBe(false);
    expect(pipeline.setMseSubtitleTrack(-1)).toBe(true);
    expect(hls.subtitleDisplay).toBe(false);
    expect(pipeline.setMseSubtitleTrack(1)).toBe(true);
    expect(hls.subtitleTrack).toBe(1);
    expect(pipeline.streamInfo()).toEqual({
      videoCodec: 'avc1.640028',
      audioCodec: 'mp4a.40.2',
      videoRange: 'PQ',
      frameRate: 30,
      audioChannels: '2',
    });
    pipeline.destroy();
    hls.emit(FakeHls.Events.AUDIO_TRACK_SWITCHED);
    expect(changed).toHaveBeenCalledOnce();
  });
});


describe('PlayerPipeline desktop DASH', () => {
  async function loadDash(
    url = 'http://host/a',
    contentType = 'application/dash+xml',
    extras: Record<string, string> | null = null,
    overrides: Partial<PlayerPipelineOptions> = {},
  ) {
    installPreviewGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(contentTypeResponse(contentType)));
    const opts = callbacks(overrides);
    const pipeline = new PlayerPipeline(opts);
    const video = videoElement();
    pipeline.setVideoElement(video);
    pipeline.load(url, extras);
    await settle();
    return { pipeline, video, opts };
  }

  // Two audio tracks: Shaka lists each video once per audio pairing.
  const multiAudio = () => vi.spyOn(FakeShakaPlayer.prototype, 'getVariantTracks').mockReturnValue(
    [[480, 1000000], [720, 2000000], [1080, 4000000]].flatMap(([height, video], videoId) =>
      [[10, 128000], [11, 384000]].map(([audioId, audio]) => ({
        active: height === 1080 && audioId === 10, audioCodec: 'mp4a.40.2', channelsCount: 2, frameRate: 25,
        hdr: null, videoCodec: 'avc1.640028', bandwidth: video + audio, width: Math.round(height * 16 / 9), height,
        videoId, audioId,
      }))) as unknown as FakeShakaPlayer['variantTracks'],
  );

  it('pins one Shaka video across its audio pairings, keeping its DRM', async () => {
    multiAudio();
    const { pipeline } = await loadDash('http://host/a.mpd', 'application/dash+xml', {
      'inputstream.adaptive.license_type': 'com.widevine.alpha',
      'inputstream.adaptive.license_key': 'http://host/license',
    }, { qualityRule: () => ({ kind: 'tier', height: 720, bandwidth: 2128000 }) });
    const player = lastShakaPlayer();

    expect(player?.configure).toHaveBeenCalledWith(expect.objectContaining({
      drm: expect.objectContaining({ preferredKeySystems: ['com.widevine.alpha'] }),
    }));
    expect(player?.configure).toHaveBeenLastCalledWith({ restrictions: {
      minBandwidth: 2128000, maxBandwidth: 2384000, minHeight: 720, maxHeight: 720,
      minWidth: 1280, maxWidth: 1280,
    } });
    expect(pipeline.engineQualityTiers()?.map(tier => tier.bandwidth)).toEqual([1128000, 2128000, 4128000]);
    expect(pipeline.drmLabel()).toBe('Widevine');
  });

  it('pins the requested Shaka video across audio changes with overlapping rates', async () => {
    const tracks = [4000000, 4200000].flatMap((rate, videoId) =>
      [128000, 384000].map((audio, audioId) => ({
        width: 1920, height: 1080, videoId, audioId, bandwidth: rate + audio, active: videoId === 1 && audioId === 0,
      })));
    vi.spyOn(FakeShakaPlayer.prototype, 'getVariantTracks').mockReturnValue(
      tracks as unknown as FakeShakaPlayer['variantTracks'],
    );
    await loadDash('http://host/a.mpd', 'application/dash+xml', null, {
      qualityRule: () => ({ kind: 'tier', height: 1080, bandwidth: 4128000 }),
    });
    const player = lastShakaPlayer()!;
    expect(player.configure).toHaveBeenCalledWith(expect.objectContaining({ abr: { enabled: false } }));
    expect(player.selectVariantTrack).toHaveBeenLastCalledWith(tracks[0], true);
    tracks[2].active = false;
    tracks[3].active = true;
    player.emit('variantchanged');
    expect(player.selectVariantTrack).toHaveBeenLastCalledWith(tracks[1], true);
    tracks[3].active = false;
    tracks[1].active = true;
    player.emit('variantchanged');
    expect(player.selectVariantTrack).toHaveBeenCalledTimes(2);
  });

  it('updates even hidden Shaka tiers when the active audio changes', async () => {
    const getTracks = multiAudio();
    const { pipeline } = await loadDash('http://host/a.mpd', 'application/dash+xml', null, {
      qualityRule: () => ({ kind: 'max', height: 720 }),
    });
    const visible = lastShakaPlayer()!.getVariantTracks().slice(0, 4);
    getTracks.mockReturnValue(visible.map((track, index) => ({ ...track, active: index === 3 })));
    expect(pipeline.engineQualityTiers()?.map(tier => tier.bandwidth)).toEqual([1384000, 2384000, 4384000]);
  });

  it('plays the lowest Shaka video when the cap is below every one', async () => {
    multiAudio();
    await loadDash('http://host/a.mpd', 'application/dash+xml', null, {
      qualityRule: () => ({ kind: 'max', height: 360 }),
    });
    expect(lastShakaPlayer()?.configure).toHaveBeenLastCalledWith({ restrictions: {
      minBandwidth: 1128000, maxBandwidth: 1384000, minHeight: 480, maxHeight: 480,
      minWidth: 853, maxWidth: 853,
    } });
  });

  it('caps Shaka by height, so every audio track stays playable', async () => {
    multiAudio();
    await loadDash('http://host/a.mpd', 'application/dash+xml', null, {
      qualityRule: () => ({ kind: 'max', height: 720 }),
    });
    expect(lastShakaPlayer()?.configure).toHaveBeenLastCalledWith({ restrictions: { maxHeight: 720 } });
  });

  it.each([
    [[720, 1080, 3000000], [2560, 1068, 6000000]],
    [[640, 360, 1000000], [1920, 800, 4000000], [3440, 900, 7000000], [2560, 1068, 6000000]],
  ])('keeps all compliant Shaka tracks under a 1080p cap starting with %j', async (...sizes) => {
    const tracks = sizes.map(([width, height, bandwidth], videoId) => ({ width, height, bandwidth, videoId }));
    vi.spyOn(FakeShakaPlayer.prototype, 'getVariantTracks').mockReturnValue(
      tracks as unknown as FakeShakaPlayer['variantTracks'],
    );
    await loadDash('http://host/a.mpd', 'application/dash+xml', null, {
      qualityRule: () => ({ kind: 'max', height: 1080 }),
    });
    const calls = lastShakaPlayer()!.configure.mock.calls;
    const limits = calls[calls.length - 1][0].restrictions as Record<string, number>;
    const playable = tracks.filter(({ width, height, bandwidth }) =>
      Math.max(width, height) <= (limits.maxWidth ?? Infinity)
      && Math.min(width, height) <= limits.maxHeight
      && bandwidth <= (limits.maxBandwidth ?? Infinity));
    expect(playable).toEqual(tracks.slice(0, -1));
  });

  it('lets Shaka play padded 1080p but excludes cropped 1440p', async () => {
    vi.spyOn(FakeShakaPlayer.prototype, 'getVariantTracks').mockReturnValue(
      [[1280, 720, 3000000], [1920, 1088, 6000000], [2560, 1068, 8000000]]
        .map(([width, height, bandwidth], videoId) => ({ width, height, bandwidth, videoId })) as unknown as FakeShakaPlayer['variantTracks'],
    );
    await loadDash('http://host/a.mpd', 'application/dash+xml', null, {
      qualityRule: () => ({ kind: 'max', height: 1080 }),
    });
    expect(lastShakaPlayer()?.configure).toHaveBeenLastCalledWith({
      restrictions: { maxHeight: 1088, maxWidth: 1920 },
    });
  });

  it.each([
    { kind: 'max', height: 720 } as const,
    { kind: 'tier', height: 720, bandwidth: 3000000 } as const,
  ])('keeps the full menu after Shaka filters tracks for %o', async rule => {
    const tracks = [[1280, 720, 3000000], [2560, 1068, 8000000]]
      .map(([width, height, bandwidth], videoId) => ({ width, height, bandwidth, videoId })) as unknown as FakeShakaPlayer['variantTracks'];
    vi.spyOn(FakeShakaPlayer.prototype, 'getVariantTracks').mockImplementation(function (this: FakeShakaPlayer) {
      const restricted = this.configure.mock.calls.some(([config]) => 'restrictions' in config);
      return restricted ? tracks.slice(0, 1) : tracks;
    });
    const { pipeline } = await loadDash('http://host/a.mpd', 'application/dash+xml', null, { qualityRule: () => rule });
    expect(lastShakaPlayer()?.getVariantTracks()).toHaveLength(1);
    expect(pipeline.engineQualityTiers()?.map(tier => tier.width)).toEqual([1280, 2560]);
  });

  it.each([
    [8000000, { maxHeight: 1088, maxBandwidth: 7000000 }],
    [4000000, { maxHeight: 1088, minBandwidth: 6000000 }],
    [6500000, { minHeight: 1080, maxHeight: 1088 }],
  ])('excludes a %i bps Shaka video inside the allowed width and height bounds', async (rate, restrictions) => {
    const tracks = [[1920, 1088, 6000000], [3440, 1080, 7000000], [2560, 1068, rate]]
      .map(([width, height, bandwidth], videoId) => ({ width, height, bandwidth, videoId }));
    vi.spyOn(FakeShakaPlayer.prototype, 'getVariantTracks').mockReturnValue(
      tracks as unknown as FakeShakaPlayer['variantTracks'],
    );
    await loadDash('http://host/a.mpd', 'application/dash+xml', null, {
      qualityRule: () => ({ kind: 'max', height: 1080 }),
    });
    expect(lastShakaPlayer()?.configure).toHaveBeenLastCalledWith({ restrictions });
  });

  it('seeds Shaka with a high estimate for Highest', async () => {
    await loadDash('http://host/a.mpd', 'application/dash+xml', null, {
      qualityRule: () => ({ kind: 'highest' }),
    });

    expect(lastShakaPlayer()?.configure).toHaveBeenCalledWith({
      streaming: { bufferingGoal: CONFIG.PLAYER.BUFFER_LENGTH },
      abr: { defaultBandwidthEstimate: 1000000000 },
    });
  });

  it('routes a detected DASH content type through Shaka', async () => {
    const { pipeline, video } = await loadDash();
    const player = lastShakaPlayer();

    expect(player?.configure).toHaveBeenCalledWith({
      streaming: { bufferingGoal: CONFIG.PLAYER.BUFFER_LENGTH },
    });
    expect(player?.attach).toHaveBeenCalledWith(video);
    expect(player?.load).toHaveBeenCalledWith('http://host/a');
    expect(video.play).toHaveBeenCalledOnce();
    expect(pipeline.isMseActive()).toBe(true);
  });

  it('routes an .mpd URL through Shaka when the probe is inconclusive', async () => {
    const { pipeline } = await loadDash('http://host/a.mpd', 'application/octet-stream');

    expect(lastShakaPlayer()?.load).toHaveBeenCalledWith('http://host/a.mpd');
    expect(pipeline.isMseActive()).toBe(true);
  });

  it('configures Widevine and applies license request headers', async () => {
    const { pipeline } = await loadDash(
      'http://host/a.mpd',
      'application/dash+xml',
      {
        'inputstream.adaptive.license_type': 'com.widevine.alpha',
        'inputstream.adaptive.license_key':
          'http://host/license|authorization=Bearer%20token',
      },
    );
    const player = lastShakaPlayer();
    const request = { headers: {} as Record<string, string> };
    player?.requestFilters[0]?.(2, request);

    expect(player?.configure).toHaveBeenCalledWith({
      streaming: { bufferingGoal: CONFIG.PLAYER.BUFFER_LENGTH },
      drm: {
        preferredKeySystems: ['com.widevine.alpha'],
        servers: { 'com.widevine.alpha': 'http://host/license' },
      },
    });
    expect(request.headers).toEqual({ authorization: 'Bearer token' });
    expect(pipeline.drmLabel()).toBe('Widevine');
  });

  it('configures inline ClearKey keys and its OSD label', async () => {
    const kid = '00112233445566778899aabbccddeeff';
    const key = 'ffeeddccbbaa99887766554433221100';
    const { pipeline } = await loadDash('http://host/a.mpd', 'application/dash+xml', {
      'inputstream.adaptive.license_type': 'org.w3.clearkey',
      'inputstream.adaptive.license_key': `${kid}:${key}`,
    });
    expect(lastShakaPlayer()?.configure).toHaveBeenCalledWith({
      streaming: { bufferingGoal: CONFIG.PLAYER.BUFFER_LENGTH },
      drm: { preferredKeySystems: ['org.w3.clearkey'], servers: {}, clearKeys: { [kid]: key } },
    });
    expect(pipeline.drmLabel()).toBe('ClearKey');
  });

  it('applies ClearKey headers to license requests only', async () => {
    const { pipeline } = await loadDash('http://host/a.mpd', 'application/dash+xml', {
      'inputstream.adaptive.drm_legacy': 'org.w3.clearkey|https://host/license|x-token=v',
    });
    const player = lastShakaPlayer();
    const license = { headers: {} as Record<string, string> };
    const segment = { headers: {} as Record<string, string> };
    player?.requestFilters[0]?.(2, license);
    player?.requestFilters[0]?.(1, segment);
    expect(license.headers).toEqual({ 'x-token': 'v' });
    expect(segment.headers).toEqual({});
    expect(pipeline.drmLabel()).toBe('ClearKey');
    pipeline.destroy();
    expect(pipeline.drmLabel()).toBe('');
  });

  it('rejects malformed ClearKey configuration before creating a player', async () => {
    const { opts } = await loadDash('http://host/a.mpd', 'application/dash+xml', {
      'inputstream.adaptive.license_type': 'org.w3.clearkey',
      'inputstream.adaptive.license_key': 'invalid',
    });
    expect(lastShakaPlayer()).toBeUndefined();
    expect(opts.onError).toHaveBeenCalledOnce();
  });

  it('exposes DASH track controls', async () => {
    const { pipeline } = await loadDash();
    const player = lastShakaPlayer();

    expect(pipeline.mseAudioOptions()).toEqual([
      { index: 0, name: 'Track 1', lang: 'l1', isDefault: true, active: false },
      { index: 1, name: '', lang: 'l2', isDefault: false, active: true },
    ]);
    expect(pipeline.setMseAudioTrack(0)).toBe(true);
    expect(player?.selectAudioTrack).toHaveBeenCalledWith(player?.audioTracks[0]);
    expect(pipeline.setMseAudioTrack(9)).toBe(false);

    expect(pipeline.mseSubtitleOptions()).toEqual([
      { index: 0, name: 'Track 1', lang: 'l1', isDefault: true, isForced: false, active: true },
      { index: 1, name: '', lang: 'l2', isDefault: false, isForced: true, active: false },
    ]);
    expect(pipeline.setMseSubtitleTrack(-1)).toBe(true);
    expect(player?.selectTextTrack).toHaveBeenCalledWith();
    expect(pipeline.mseSubtitleOptions().every(option => !option.active)).toBe(true);
    expect(pipeline.setMseSubtitleTrack(1)).toBe(true);
    expect(player?.selectTextTrack).toHaveBeenCalledWith(player?.textTracks[1]);
    expect(pipeline.setMseSubtitleTrack(9)).toBe(false);
  });

  it('reports the playing codecs to the OSD', async () => {
    const { pipeline } = await loadDash();

    expect(pipeline.streamInfo()).toEqual({
      videoCodec: 'hvc1.2.4.L120.90',
      audioCodec: 'ec-3',
      videoRange: 'PQ',
      frameRate: 24,
      audioChannels: '6',
      audioAtmos: false,
    });
  });

  it('reapplies track picks once Shaka has loaded the streams', async () => {
    const { opts } = await loadDash();

    expect(opts.onAudioTracksUpdated).toHaveBeenCalledOnce();
    expect(opts.onSubtitleTracksUpdated).toHaveBeenCalledOnce();
  });

  it.each(['adaptation', 'variantchanged'])('refreshes stream information on %s', async event => {
    const { pipeline, opts } = await loadDash();
    const player = lastShakaPlayer()!;
    player.variantTracks[0].frameRate = 60;
    player.variantTracks[0].hdr = 'HLG';

    player.emit(event);

    expect(opts.onAudioTracksUpdated).toHaveBeenCalledTimes(2);
    expect(pipeline.streamInfo()).toMatchObject({ frameRate: 60, videoRange: 'HLG' });

    pipeline.destroy();
    player.emit(event);
    expect(opts.onAudioTracksUpdated).toHaveBeenCalledTimes(2);
  });

  it('does not recurse when Shaka reports the applied subtitle visibility', async () => {
    const onSubtitleTracksUpdated = vi.fn();
    let pipeline: PlayerPipeline;
    onSubtitleTracksUpdated.mockImplementation(() => {
      pipeline.setMseSubtitleTrack(-1);
    });
    installPreviewGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      contentTypeResponse('application/dash+xml'),
    ));
    pipeline = new PlayerPipeline(callbacks({ onSubtitleTracksUpdated }));
    pipeline.setVideoElement(videoElement());

    pipeline.load('http://host/a.mpd', null);
    await settle();

    const player = lastShakaPlayer();
    expect(onSubtitleTracksUpdated).toHaveBeenCalledTimes(2);
    expect(player?.selectTextTrack).toHaveBeenCalledOnce();
    expect(player?.textTracks.every(track => !track.active)).toBe(true);
  });

  it('lets Shaka handle recoverable errors and reports critical errors once', async () => {
    const { opts } = await loadDash();
    const player = lastShakaPlayer();

    player?.emit('error', { severity: 1, category: 1, code: 1001 });
    expect(opts.onError).not.toHaveBeenCalled();

    player?.emit('error', {
      severity: 2,
      category: 6,
      code: 6007,
      data: [{ code: 1002, data: [] }],
    });
    player?.emit('error', {
      severity: 2,
      category: 6,
      code: 6007,
      data: [{ code: 1002, data: [] }],
    });
    expect(opts.onError).toHaveBeenCalledOnce();
    expect(vi.mocked(opts.onError).mock.calls[0]).toEqual([]);
  });

  it('reports a rejected Shaka license as terminal', async () => {
    const { opts } = await loadDash();
    lastShakaPlayer()?.emit('error', {
      severity: 2,
      category: 6,
      code: 6007,
      data: [{ code: 1001, data: ['http://host/license', 403] }],
    });
    expect(opts.onError).toHaveBeenCalledWith('unsupported');
  });

  it('destroys the Shaka player when the pipeline tears down', async () => {
    const { pipeline } = await loadDash();
    const player = lastShakaPlayer();

    pipeline.destroy();
    await settle();

    expect(player?.destroy).toHaveBeenCalledOnce();
    expect(pipeline.isMseActive()).toBe(false);
  });

  it.each([false, true])('waits for old teardown before direct playback (explicit=%s)', async direct => {
    const { pipeline, video } = await loadDash();
    const oldPlayer = lastShakaPlayer()!;
    const teardown = deferred();
    oldPlayer.destroy.mockImplementation(() => teardown.promise.then(() => {
      video.removeAttribute('src');
    }));
    vi.mocked(fetch).mockClear().mockResolvedValue(contentTypeResponse('video/mp4'));

    pipeline.load('http://host/b.mp4', null, { direct });
    await settle();

    expect(oldPlayer.destroy).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(video.play).toHaveBeenCalledOnce();
    expect(video.getAttribute('src')).toBeNull();

    teardown.resolve();
    await vi.waitFor(() => expect(video.src).toBe('http://host/b.mp4'));
    expect(video.play).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['Shaka', 'application/dash+xml'],
    ['HLS', 'application/vnd.apple.mpegurl'],
    ['MPEG-TS', 'video/mp2t'],
  ])('waits for old teardown before attaching %s', async (kind, contentType) => {
    const { pipeline, video } = await loadDash();
    const oldPlayer = lastShakaPlayer()!;
    const teardown = deferred();
    oldPlayer.destroy.mockReturnValue(teardown.promise);
    vi.mocked(fetch).mockClear().mockResolvedValue(contentTypeResponse(contentType));

    pipeline.load('http://host/b', null);
    await settle();

    expect(FakeShakaPlayer.instances).toHaveLength(1);
    expect(FakeHls.instances).toHaveLength(0);
    expect(fakeMpegts.createPlayer).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    teardown.resolve();
    await vi.waitFor(() => {
      if (kind === 'Shaka') {
        expect(FakeShakaPlayer.instances).toHaveLength(2);
        expect(lastShakaPlayer()?.attach).toHaveBeenCalledWith(video);
        expect(lastShakaPlayer()?.load).toHaveBeenCalledWith('http://host/b');
      } else if (kind === 'HLS') {
        expect(FakeHls.instances).toHaveLength(1);
        expect(FakeHls.instances[0].attachMedia).toHaveBeenCalledWith(video);
      } else {
        expect(fakeMpegts.createPlayer).toHaveBeenCalledOnce();
        expect(fakeMpegts.createPlayer.mock.results[0].value.attachMediaElement)
          .toHaveBeenCalledWith(video);
      }
    });
  });

  it('retains teardown across stop and starts only the newest queued tune', async () => {
    const { pipeline, video } = await loadDash();
    const oldPlayer = lastShakaPlayer()!;
    const teardown = deferred();
    oldPlayer.destroy.mockReturnValue(teardown.promise);
    const logs = vi.spyOn(console, 'log');

    pipeline.destroy();
    pipeline.load('http://host/b.mp4', null, { direct: true });
    pipeline.load('http://host/c.mp4', null, { direct: true });
    await settle();

    expect(video.play).toHaveBeenCalledOnce();
    teardown.resolve();
    await settle();

    expect(video.src).toBe('http://host/c.mp4');
    expect(video.play).toHaveBeenCalledTimes(2);
    expect(oldPlayer.destroy).toHaveBeenCalledOnce();
    const text = logs.mock.calls.map(args => args.join(' ')).join('\n');
    expect(text).toContain('event=playback.mse.teardown.cancelled load=3 owner=(load=1)');
    expect(text).toContain('reason=superseded');
    expect(text).toContain('event=playback.mse.destroy.completed load=1');
    expect(text).toContain('event=playback.mse.teardown.resumed load=4 owner=(load=1)');
  });

  it.each(['stop', 'replace'])('cancels a queued tune on %s', async action => {
    const { pipeline, video, opts } = await loadDash();
    const teardown = deferred();
    lastShakaPlayer()!.destroy.mockReturnValue(teardown.promise);

    pipeline.load('http://host/b.mp4', null, { direct: true });
    if (action === 'stop') pipeline.destroy();
    else pipeline.setVideoElement(videoElement());
    teardown.resolve();
    await settle();

    expect(video.play).toHaveBeenCalledOnce();
    expect(video.getAttribute('src')).toBeNull();
    expect(opts.onError).not.toHaveBeenCalled();
  });

  it('waits for failed-load cleanup before starting channel fallback', async () => {
    const attach = deferred();
    FakeShakaPlayer.pendingAttach = attach.promise;
    const { pipeline, video, opts } = await loadDash();
    const oldPlayer = lastShakaPlayer()!;
    const teardown = deferred();
    oldPlayer.load.mockRejectedValue(new Error('Synthetic load failure'));
    oldPlayer.destroy.mockImplementation(() => teardown.promise.then(() => {
      video.removeAttribute('src');
    }));
    vi.mocked(opts.onError).mockImplementation(() => {
      pipeline.load('http://host/b.mp4', null, { direct: true });
    });

    attach.resolve();
    await vi.waitFor(() => expect(opts.onError).toHaveBeenCalledOnce());
    expect(oldPlayer.destroy).toHaveBeenCalledOnce();
    expect(video.play).not.toHaveBeenCalled();
    expect(video.getAttribute('src')).toBeNull();

    teardown.resolve();
    await vi.waitFor(() => expect(video.src).toBe('http://host/b.mp4'));
    expect(video.play).toHaveBeenCalledOnce();
  });

  it('reports teardown failure only for the latest tune and requires a fresh video', async () => {
    const { pipeline, video, opts } = await loadDash();
    const teardown = deferred();
    lastShakaPlayer()!.destroy.mockReturnValue(teardown.promise);
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});

    pipeline.load('http://host/b.mp4', null, { direct: true });
    pipeline.load('http://host/c.mp4', null, { direct: true });
    teardown.reject(new Error('Synthetic teardown failure'));
    await settle();

    expect(opts.onError).toHaveBeenCalledOnce();
    const text = warnings.mock.calls.map(args => args.join(' ')).join('\n');
    expect(text).toContain('event=playback.mse.destroy.failed load=1 source=shaka');
    expect(text).toContain('event=playback.mse.teardown.blocked load=3 owner=(load=1)');
    expect(text).not.toContain('Synthetic teardown failure');
    expect(video.getAttribute('src')).toBeNull();
    expect(video.play).toHaveBeenCalledOnce();
    pipeline.load('http://host/d.mp4', null, { direct: true });
    await settle();
    expect(opts.onError).toHaveBeenCalledTimes(2);
    expect(video.play).toHaveBeenCalledOnce();

    const fresh = videoElement();
    pipeline.setVideoElement(fresh);
    pipeline.load('http://host/d.mp4', null, { direct: true });
    expect(fresh.src).toBe('http://host/d.mp4');
    expect(fresh.play).toHaveBeenCalledOnce();
  });

  it('does not load an old Shaka stream after a newer tune', async () => {
    let resolveAttach: (() => void) | undefined;
    FakeShakaPlayer.pendingAttach = new Promise(resolve => {
      resolveAttach = resolve;
    });
    installPreviewGlobals();
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(contentTypeResponse('application/dash+xml'))
      .mockResolvedValueOnce(contentTypeResponse('video/mp4')));
    const pipeline = new PlayerPipeline(callbacks());
    const video = videoElement();
    pipeline.setVideoElement(video);

    pipeline.load('http://host/a.mpd', null);
    await settle();
    const oldPlayer = lastShakaPlayer();
    pipeline.load('http://host/b', null);
    await settle();
    resolveAttach?.();
    await settle();

    expect(oldPlayer?.destroy).toHaveBeenCalledOnce();
    expect(oldPlayer?.load).not.toHaveBeenCalled();
    expect(video.src).toBe('http://host/b');
  });
});

describe('PlayerPipeline manifest loading', () => {
  it.each<[string, Fault, string]>([
    ['a missing stream', { status: 404, headers: { 'content-type': 'text/html' } }, ''],
    ['an unreachable host', { networkError: true }, ''],
    ['a sniffed body cut off partway', {
      headers: { 'content-type': 'application/octet-stream' }, body: '#EXTM3U\n#EXT-X-VERSION:3\n', resetAfterBytes: 4,
    }, ''],
    ['a stream type the server names', { headers: { 'content-type': 'video/mp2t' }, body: 'G@' }, 'video/mp2t'],
  ])('classifies %s', async (_name, fault, type) => {
    vi.stubGlobal('fetch', faultFetch(() => fault));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const internals = new PlayerPipeline(callbacks()) as unknown as {
      detectContentType(url: string, loadToken: number): Promise<string>;
    };

    expect(await internals.detectContentType('http://host/a', 1)).toBe(type);
  });

  // A held read keeps the panel connection that a one-connection account needs to tune.
  it('stops sniffing a stream type whose body stalls after its headers on webOS 4', async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    vi.stubGlobal('AbortController', LegacyAbortController);
    vi.stubGlobal('fetch', faultFetch(() => ({
      headers: { 'content-type': 'application/octet-stream' }, body: '<?xml version="1.0"?>', stallAfterBytes: 5,
    })));
    const pipeline = new PlayerPipeline(callbacks());
    const internals = pipeline as unknown as {
      detectContentType(url: string, loadToken: number): Promise<string>;
    };

    let result: string | null = null;
    void internals.detectContentType('http://host/a', 1).then(ct => { result = ct; });
    await vi.advanceTimersByTimeAsync(CONFIG.PLAYER.MANIFEST_TIMEOUT);

    expect(result).toBe('');
  });

  it('delivers parsed audio, subtitle, CC, and variant declarations', async () => {
    const manifest = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Track 1",LANGUAGE="l1",DEFAULT=YES',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Track 2",LANGUAGE="l2"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="Track 3",LANGUAGE="l3",FORCED=YES,URI="s.m3u8"',
      '#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="c",NAME="Track 4",LANGUAGE="l4",INSTREAM-ID="CC1",DEFAULT=YES',
      '#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720,FRAME-RATE=30,CODECS="avc1.42c00d,mp4a.40.2",AUDIO="a",SUBTITLES="s",CLOSED-CAPTIONS="c"',
      'v.m3u8',
    ].join('\n');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(manifest)));
    const onManifest = vi.fn();
    const pipeline = new PlayerPipeline(callbacks({ onManifest }));
    const internals = pipeline as unknown as {
      loadManifest(url: string, seq: number, loadToken: number): Promise<void>;
    };

    await internals.loadManifest('http://host/a', 0, 1);

    expect(onManifest).toHaveBeenCalledWith({
      audio: [
        { name: 'Track 1', lang: 'l1', isDefault: true },
        { name: 'Track 2', lang: 'l2', isDefault: false },
      ],
      subtitles: [
        { name: 'Track 3', lang: 'l3', isDefault: false, isForced: true },
      ],
      closedCaptions: [
        { name: 'Track 4', lang: 'l4', instreamId: 'CC1', isDefault: true },
      ],
      variants: [{
        width: 1280,
        height: 720,
        videoCodec: 'avc1.42c00d',
        audioCodec: 'mp4a.40.2',
        atmos: false,
        videoRange: '',
        frameRate: 30,
        bandwidth: 1,
        averageBandwidth: 0,
      }],
      qualityTiers: [{ width: 1280, height: 720, bandwidth: 1, averageBandwidth: 0 }],
      masterUrl: 'http://host/a',
    });
  });

  it('aborts the previous manifest probe when a new one starts', async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', vi.fn((_url: string, opts: RequestInit) => {
      signals.push(opts.signal as AbortSignal);
      return new Promise<Response>((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')));
      });
    }));
    const pipeline = new PlayerPipeline(callbacks());
    const internals = pipeline as unknown as {
      loadManifest(url: string, seq: number, loadToken: number): Promise<void>;
    };

    const first = internals.loadManifest('http://host/a', 0, 1);
    await settle();
    const second = internals.loadManifest('http://host/b', 0, 2);
    await settle();

    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    pipeline.destroy();
    await Promise.all([first, second]);
  });
});
