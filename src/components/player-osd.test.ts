// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyPointerGone } from '../navigation/input-mode';
import { Focus } from '../navigation/focus-scope';
import { CONFIG } from '../config';
import { StorageService } from '../services/storage-service';
import type { Channel, Programme, VodQueueItem } from '../types';
import type { DvrState } from '../utils/dvr';
import { formatTime } from '../utils/time';
import { PlayerOsd, upNextCard, vodHeading, type PlayerOsdOptions, type PlayerOsdSnapshot } from './player-osd';
import { normalizeLlmConfig } from '../services/llm/config';
import { ParentalControlService } from '../services/parental-control';
import { ProgramTranslation, resetProgramTranslationForTests, TRANSLATION_DWELL_MS } from './program-translation';

const { translateProgram } = vi.hoisted(() => ({ translateProgram: vi.fn() }));
vi.mock('../services/epg-translation', () => ({
  EPG_TRANSLATION_FEATURE: 'epg-translation',
  translatePrograms: (items: unknown[], target: string, signal: AbortSignal) => Promise.all(items.map(item =>
    Promise.resolve(translateProgram(item, target, signal)).then((text: unknown) => ({ text }), (error: unknown) => ({ error })))),
}));

const CHANNEL: Channel = {
  id: 'ch1',
  name: 'Alpha',
  logo: 'http://host/logo',
  group: 'Group 1',
  url: 'http://host/a',
  extras: null,
  playlistIds: [],
  catchup: '',
  catchupSource: '',
  catchupDays: 0,
};

const PROGRAMME: Programme = {
  start: new Date('2026-01-01T10:00:00Z'),
  stop: new Date('2026-01-01T11:00:00Z'),
  title: 'Programme 1',
  description: 'Description 1',
  category: 'Category 1',
  icon: 'http://host/icon',
};

function playback(duration: number, position = 0, paused = false) {
  return { duration, position, paused };
}

function snapshot(overrides: Partial<PlayerOsdSnapshot> = {}): PlayerOsdSnapshot {
  return {
    playback: null,
    channel: CHANNEL,
    channelNumber: 1,
    failure: null,
    catchup: null,
    movieFile: false,
    vodTitle: null,
    vodDetail: '',
    upNextSeconds: 0,
    upNext: null,
    episodeNav: null,
    dvr: null,
    nowPlaying: null,
    upcoming: null,
    streamInfo: null,
    scrub: null,
    ...overrides,
  };
}

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    right: left + width,
    top,
    bottom: top + height,
    width,
    height,
  } as DOMRect;
}

describe('PlayerOsd', () => {
  let container: HTMLElement;
  let state: PlayerOsdSnapshot;
  let callbacks: PlayerOsdOptions;
  let osd: PlayerOsd;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    container = document.createElement('div');
    container.innerHTML = '<div id="player-osd"></div>';
    document.body.appendChild(container);
    state = snapshot();
    callbacks = {
      getSnapshot: () => state,
      canAutoReveal: () => true,
      canSeek: () => true,
      onSeekFraction: vi.fn(),
      onHoverFraction: vi.fn(),
      onPauseToggle: vi.fn(),
      onGoLive: vi.fn(),
      onResync: vi.fn(),
      onPlayNext: vi.fn(),
      onCancelNext: vi.fn(),
      onSkipEpisode: vi.fn(),
    };
    osd = new PlayerOsd(container, callbacks);
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('shows, hides, auto-reveals, and stays visible while paused', () => {
    state = snapshot({ playback: playback(120), vodTitle: 'Video 1' });

    osd.show();
    expect(osd.isVisible()).toBe(true);
    expect(container.querySelector('#player-osd')?.classList.contains('hidden')).toBe(false);
    vi.advanceTimersByTime(CONFIG.PLAYER.DEFAULT_PLAYER_OSD_TIMEOUT_MS);
    expect(osd.isVisible()).toBe(false);

    container.dispatchEvent(new MouseEvent('mousemove', {
      bubbles: true,
      clientX: 12,
      clientY: 34,
    }));
    expect(osd.isVisible()).toBe(true);
    expect(osd.pointerPosition()).toEqual({ x: 12, y: 34 });

    state = { ...state, playback: playback(120, 0, true) };
    osd.resetTimer();
    vi.advanceTimersByTime(CONFIG.PLAYER.DEFAULT_PLAYER_OSD_TIMEOUT_MS);
    expect(osd.isVisible()).toBe(true);

    osd.clearPointer();
    osd.hide();
    expect(osd.pointerPosition()).toEqual({ x: null, y: null });
    expect(container.querySelector('#player-osd')?.classList.contains('hidden')).toBe(true);
  });

  it.each(['left', 'right'] as const)('keeps %s episode navigation in the row at the series boundary', direction => {
    const scope = Focus.register({ id: 'view.player', root: container, defaultKey: () => null });
    Focus.setBase(() => scope);
    try {
      state = snapshot({ playback: playback(120, 30), vodTitle: 'Series 1',
        stepRange: { min: 0, max: 120 }, episodeNav: { previous: true, next: true } });
      callbacks.onSkipEpisode = step => {
        state = { ...state, episodeNav: { previous: step > 0, next: step < 0 } };
        osd.render();
      };
      osd.show();
      for (const action of ['down', direction, direction, 'select'] as const) {
        expect(osd.handleControlKey(action, true)).toBe(true);
      }
      expect(scope.focusKey).toBe('playpause');
      const inward = direction === 'left' ? 'right' : 'left';
      expect(osd.handleControlKey(inward, true)).toBe(true);
      expect(scope.focusKey).toBe(inward === 'right' ? 'step:1' : 'step:-1');
    } finally {
      Focus.uninstall();
    }
  });

  it('keeps the button picked on the Up Next card across a tick, and no focus once the card goes', () => {
    const scope = Focus.register({ id: 'view.player', root: container, defaultKey: () => null });
    Focus.setBase(() => scope);
    try {
      const next = { title: 'Video 2', detail: '', image: '', poster: true };
      state = snapshot({ channel: null, vodTitle: 'Video 1', upNextSeconds: 10, upNext: next });
      osd.show();
      expect(scope.focusKey).toBe('next-play');
      expect(osd.handleControlKey('right', true)).toBe(true);
      state = { ...state, upNextSeconds: 9 };
      osd.render();
      expect(scope.focusKey).toBe('next-cancel');
      state = snapshot({ channel: null, vodTitle: 'Video 2', playback: playback(120) });
      osd.render();
      expect(scope.focusKey).toBeNull();
    } finally {
      Focus.uninstall();
    }
  });

  it('uses the configured auto-hide timeout', () => {
    StorageService.setPlayerOsdTimeoutMs(3000);
    osd.show();
    vi.advanceTimersByTime(2999);
    expect(osd.isVisible()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(osd.isVisible()).toBe(false);
  });

  it('renders representative Live, catch-up, VOD, and up-next layouts', () => {
    state = snapshot({
      playback: playback(120, 30),
      nowPlaying: PROGRAMME,
      upcoming: { ...PROGRAMME, title: 'Programme 2' },
      streamInfo: {
        resolution: { tier: 'hd', label: 'Info 1' },
        hdr: 'HDR',
        drm: 'PlayReady',
        fps: '30',
        videoCodec: 'Codec 1',
        audioCodec: 'Codec 2 5.1',
        audio: 'Track 1',
        subtitle: 'Track 2',
      },
    });
    osd.show();
    expect(container.textContent).toContain('Alpha');
    expect(container.textContent).toContain('Programme 1');
    expect(container.textContent).toContain('Programme 2');
    expect(container.textContent).toContain('Info 1');
    expect(container.textContent).toContain('HDR');
    expect(container.textContent).toContain('PlayReady');
    expect(container.textContent).toContain('30fps');
    expect(container.textContent).toContain('Codec 1');
    expect(container.querySelector('.si-audio-codec')?.textContent).toBe('Codec 2 5.1');
    expect(container.textContent).toContain('Audio Track: Track 1');

    state = snapshot({
      playback: playback(120, 30),
      catchup: {
        start: 1_000_000,
        end: 1_000_120,
        title: 'Programme 3',
        description: 'Description 3',
        icon: '',
      },
    });
    osd.render();
    expect(container.textContent).toContain('Programme 3');
    expect(container.querySelector('[data-seekbar]')).not.toBeNull();
    expect(container.querySelector('[data-resync]')).not.toBeNull();

    state = snapshot({ playback: playback(120, 30), channel: null, vodTitle: 'Video 1' });
    osd.render();
    expect(container.querySelector('.osd-channel-name')?.textContent).toContain('Video 1');
    expect(container.querySelector<HTMLElement>('.osd-progress-bar')?.style.width).toBe('25%');

    state = { ...state, upNextSeconds: 5, upNext: { title: 'Video 2', detail: '', image: '', poster: true } };
    osd.render();
    expect(container.textContent).toContain('Video 2');
    expect(container.querySelector('[data-next-play]')).not.toBeNull();
    expect(container.querySelector('[data-next-cancel]')).not.toBeNull();
  });

  it('does not repeat an audio-track prefix already present in the name', () => {
    state = snapshot({
      streamInfo: {
        resolution: null,
        hdr: '',
        drm: '',
        fps: '',
        videoCodec: '',
        audioCodec: '',
        audio: 'Audio Track 1',
        subtitle: '',
      },
    });

    osd.show();

    expect(container.textContent).toContain('Audio Track 1');
    expect(container.textContent).not.toContain('Audio Track: Audio Track 1');
  });

  it('updates the return-to-live control without a guide or DVR bar', () => {
    state = snapshot({ playback: playback(Infinity) });
    osd.show();
    state = { ...state, liveLag: 65_000 };
    osd.refreshProgress();
    const live = container.querySelector<HTMLButtonElement>('[data-golive][data-focusable]');
    expect(live?.textContent).toBe('Go to live');
    live!.getBoundingClientRect = () => rect(100, 980, 120, 64);
    container.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 120, clientY: 1000 }));
    expect(callbacks.onGoLive).toHaveBeenCalledOnce();
    state = { ...state, liveLag: 0 };
    osd.refreshProgress();
    expect(container.querySelector('[data-golive]')).toBeNull();
    expect(container.querySelector('.osd-dvr-live.is-live')?.textContent).toBe('LIVE');
  });

  it('refreshes progress and switches an open Live OSD to the DVR window bar without a guide', () => {
    state = snapshot({ playback: playback(Infinity, 30) });
    osd.show();
    expect(container.querySelector('[data-golive]')).toBeNull();

    const dvr: DvrState = {
      start: 0,
      end: 60,
      length: 60,
      position: 30,
      fraction: 0.5,
      behindLive: 30,
      atLiveEdge: false,
    };
    state = { ...state, dvr };
    osd.refreshProgress();
    expect(container.querySelector('[data-golive]')).not.toBeNull();
    expect(container.querySelector<HTMLElement>('.osd-progress-bar')?.style.width).toBe('50%');

    state = { ...state, dvr: { ...dvr, fraction: 0.75, behindLive: 15 } };
    osd.refreshProgress();
    expect(container.querySelector<HTMLElement>('.osd-progress-bar')?.style.width).toBe('75%');
    expect(container.querySelector('.osd-dvr-behind')?.textContent).toBe('-0:15');
  });

  it('lays a DVR window on the program timeline, with the playhead\'s time and how far behind', () => {
    vi.setSystemTime(new Date('2026-01-01T10:30:00Z'));
    // A 10-minute window, 5 minutes behind live: 10:20 to 10:30, playing 10:25.
    const dvr: DvrState = {
      start: 0, end: 600, length: 600, position: 300, fraction: 0.5, behindLive: 300, atLiveEdge: false,
    };
    state = snapshot({ playback: playback(Infinity, 300), nowPlaying: PROGRAMME, dvr });
    osd.show();
    const bar = container.querySelector<HTMLElement>('.osd-progress-bar')!;
    expect(parseFloat(bar.style.marginLeft)).toBeCloseTo(100 / 3);
    expect(parseFloat(bar.style.width)).toBeCloseTo(100 / 12);
    expect(container.querySelector('.osd-dvr-behind')?.textContent).toBe(formatTime(new Date('2026-01-01T10:25:00Z')));
    expect(container.querySelector('.osd-dvr-offset')?.textContent).toBe('-5:00');
    expect(container.querySelector('.osd-time-end')?.textContent).toBe(formatTime(PROGRAMME.stop));

    state = { ...state, dvr: { ...dvr, position: 600, behindLive: 0, atLiveEdge: true } };
    osd.refreshProgress();
    expect(parseFloat(bar.style.width)).toBeCloseTo(100 / 6);
    expect(container.querySelector('.osd-dvr-behind')?.textContent).toBe(formatTime(new Date('2026-01-01T10:30:00Z')));
    expect(container.querySelector('.osd-dvr-offset')?.textContent).toBe('');
    expect(container.querySelector('.osd-dvr-live')?.classList.contains('is-live')).toBe(true);
  });

  it('keeps a message up when the program changes beneath it', () => {
    state = snapshot({ playback: playback(Infinity, 0), nowPlaying: PROGRAMME });
    osd.show();
    osd.updateMessage('Reconnecting');
    state = { ...state, nowPlaying: { ...PROGRAMME, start: PROGRAMME.stop, stop: new Date(PROGRAMME.stop.getTime() + 3600_000) } };
    osd.refreshProgress();
    expect(container.querySelector('#player-osd')?.textContent).toContain('Reconnecting');
    expect(container.querySelector('.osd-channel-number')?.textContent).toBe('1');
    expect(container.querySelector('.osd-channel-name')?.textContent).toBe(CHANNEL.name);
  });

  it('keeps the channel header when a live resync redraws', () => {
    state = snapshot({ liveResyncing: true });
    osd.show();
    expect(container.querySelector('.osd-channel-number')?.textContent).toBe('1');
    expect(container.querySelector('.osd-channel-name')?.textContent).toBe(CHANNEL.name);
    expect(container.querySelector('.osd-message')).not.toBeNull();
  });

  it('names the episode instead of a previous channel during reconnect', () => {
    state = snapshot({ vodTitle: 'Series 1', vodDetail: 'S1 E2', reconnecting: true });
    osd.updateMessage('Reconnecting');
    osd.render();
    expect(container.querySelector('.osd-message')).not.toBeNull();
    expect(container.querySelector('.osd-channel-name')?.textContent).toBe('Series 1');
    expect(container.querySelector('.osd-vod-detail')?.textContent).toBe('S1 E2');
    expect(container.querySelector('.osd-channel-number')).toBeNull();
    expect(container.querySelector('.osd-controls')).toBeNull();
  });

  it('switches an open Live OSD to a movie file\'s seek bar once its length is known', () => {
    state = snapshot({ playback: playback(NaN, 0) });
    osd.show();
    expect(container.querySelector('[data-seekbar]')).toBeNull();

    state = { ...state, playback: playback(600, 150), movieFile: true };
    osd.refreshProgress();
    expect(container.querySelector('[data-seekbar]')).not.toBeNull();
    expect(container.querySelector('[data-playpause]')).not.toBeNull();
    expect(container.querySelector('.osd-time-end')?.textContent).toBe('10:00');
    expect(container.querySelector<HTMLElement>('.osd-progress-bar')?.style.width).toBe('25%');

    state = { ...state, playback: playback(600, 300) };
    osd.refreshProgress();
    expect(container.querySelector<HTMLElement>('.osd-progress-bar')?.style.width).toBe('50%');
    expect(container.querySelector('.osd-time-current')?.textContent).toBe('5:00');
  });

  it('keeps a message over a movie file until playback renders the OSD', () => {
    state = snapshot({ playback: playback(600, 150), movieFile: true });
    osd.show();
    osd.updateMessage('Resyncing');
    osd.refreshProgress();
    expect(container.querySelector('.osd-message')?.textContent).toBe('Resyncing');
  });

  it('marks a pending seek target with its time, jump, and preview tile', () => {
    state = snapshot({ playback: playback(600, 60), vodTitle: 'Video 1' });
    osd.show();
    expect(container.querySelector('[data-scrub]')).toBeNull();

    state = snapshot({
      playback: playback(600, 60),
      vodTitle: 'Video 1',
      scrub: {
        fraction: 0.25,
        target: 150,
        delta: 90,
        behindLive: null,
        thumbnail: {
          url: 'http://host/sheet.jpg',
          tile: { x: 160, y: 90, w: 160, h: 90 },
          width: 800,
          height: 180,
        },
      },
    });
    osd.refreshProgress();
    const marker = container.querySelector<HTMLElement>('[data-scrub]')!;
    expect(marker.style.left).toBe('25%');
    expect(marker.querySelector('.osd-scrub-time')?.textContent).toBe('2:30');
    expect(marker.querySelector('.osd-scrub-delta')?.textContent).toBe('+1:30');
    const image = marker.querySelector<HTMLImageElement>('.osd-scrub-image')!;
    // A 160px tile scaled to the 320px frame: the 800x180 sheet doubles and
    // shifts so tile (160, 90) sits in the window.
    expect(image.getAttribute('src')).toBe('http://host/sheet.jpg');
    expect(image.style.width).toBe('1600px');
    expect(image.style.left).toBe('-320px');
    expect(image.style.top).toBe('-180px');

    state = snapshot({
      playback: playback(600, 60),
      dvr: { fraction: 0.5, behindLive: 0, atLiveEdge: true } as DvrState,
      scrub: { fraction: 0.4, target: 40, delta: -20, behindLive: 45, thumbnail: null },
    });
    osd.render();
    expect(container.querySelector('.osd-scrub-time')?.textContent).toBe('-0:45');
    expect(container.querySelector('.osd-scrub-delta')?.textContent).toBe('-0:20');
    expect(container.querySelector('.osd-scrub-image')).toBeNull();

    state = snapshot({ playback: playback(600, 60), dvr: state.dvr });
    osd.refreshProgress();
    expect(container.querySelector('[data-scrub]')).toBeNull();
  });

  it('names a live scrub target on the program bar by its clock time, as the bar\'s ends are', () => {
    const clock = new Date('2026-01-01T10:18:00Z');
    state = snapshot({
      playback: playback(Infinity, 600),
      dvr: { start: 0, end: 1800, length: 1800, position: 1800, fraction: 1, behindLive: 0, atLiveEdge: true },
      nowPlaying: PROGRAMME,
      liveEdgeAt: new Date('2026-01-01T10:30:00Z').getTime(),
      scrub: { fraction: 0.3, target: 1080, delta: -720, behindLive: 720, clock, thumbnail: null },
    });
    osd.show();
    expect(container.querySelector('.osd-scrub-time')?.textContent).toBe(formatTime(clock));
  });

  it('centers the bubble on the knob, pushed inward only at the ends', () => {
    const host = 1000;
    const bubble = 200;
    const restore = [
      // A hidden OSD lays out nothing, as in a browser.
      ['offsetWidth', function (this: HTMLElement) {
        return !this.closest('.hidden') && this.classList.contains('osd-scrub-bubble') ? bubble : 0;
      }],
      ['offsetLeft', function (this: HTMLElement) {
        return !this.closest('.hidden') && this.hasAttribute('data-scrub')
          ? parseFloat(this.style.left) / 100 * host : 0;
      }],
      ['clientWidth', function (this: HTMLElement) {
        return !this.closest('.hidden') && this.hasAttribute('data-scrub-host') ? host : 0;
      }],
    ].map(([name, get]) => {
      const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name as string);
      Object.defineProperty(HTMLElement.prototype, name as string, { configurable: true, get: get as () => number });
      return () => {
        if (original) Object.defineProperty(HTMLElement.prototype, name as string, original);
        else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name as string];
      };
    });
    try {
      const shift = (fraction: number): string => {
        state = snapshot({
          playback: playback(600, 60),
          vodTitle: 'Video 1',
          scrub: { fraction, target: fraction * 600, delta: 0, behindLive: null, thumbnail: null },
        });
        osd.refreshProgress();
        return container.querySelector<HTMLElement>('.osd-scrub-bubble')!.style.transform;
      };
      state = snapshot({ playback: playback(600, 60), vodTitle: 'Video 1' });
      osd.show();
      expect(shift(0.3)).toBe('translateX(-100px)');
      expect(shift(0.5)).toBe('translateX(-100px)');
      expect(shift(0.02)).toBe('translateX(-20px)');
      expect(shift(0.98)).toBe('translateX(-180px)');
      osd.render();
      expect(container.querySelector<HTMLElement>('.osd-scrub-bubble')!.style.transform)
        .toBe('translateX(-180px)');

      // Shown with a pending target: placed once the OSD can be measured.
      osd.hide();
      state = { ...state, scrub: { ...state.scrub!, fraction: 0.5, target: 300 } };
      osd.show();
      expect(container.querySelector<HTMLElement>('.osd-scrub-bubble')!.style.transform)
        .toBe('translateX(-100px)');
    } finally {
      restore.forEach(undo => undo());
    }
  });

  describe('seek-bar hover', () => {
    let frames: Map<number, FrameRequestCallback>;
    const flushFrame = () => {
      const pending = Array.from(frames.values());
      frames.clear();
      for (const fn of pending) fn(0);
    };
    const move = (clientX: number, clientY: number) =>
      container.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX, clientY }));

    beforeEach(() => {
      frames = new Map();
      let id = 0;
      vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frames.set(++id, fn); return id; });
      vi.stubGlobal('cancelAnimationFrame', (handle: number) => { frames.delete(handle); });
      state = snapshot({ playback: playback(120), vodTitle: 'Video 1' });
      osd.show();
      const seekbar = container.querySelector('[data-seekbar]') as HTMLElement;
      seekbar.getBoundingClientRect = () => rect(100, 50, 400, 20);
    });
    afterEach(() => vi.unstubAllGlobals());

    it('reports the hovered fraction once per frame and clears it on hide', () => {
      const report = vi.mocked(callbacks.onHoverFraction);
      move(150, 60);
      move(200, 60);
      expect(report).not.toHaveBeenCalled();
      flushFrame();
      expect(report.mock.calls).toEqual([[0.25]]);
      move(200, 300);
      flushFrame();
      expect(report).toHaveBeenLastCalledWith(null);
      move(300, 60);
      osd.hide();
      flushFrame();
      expect(report).toHaveBeenLastCalledWith(null);
    });

    it('clears the hover when the pointer leaves the window', () => {
      move(200, 60);
      flushFrame();
      notifyPointerGone();
      expect(callbacks.onHoverFraction).toHaveBeenLastCalledWith(null);
    });
  });

  it('repeats a held seek, stops outside the OSD, and consumes the release click', () => {
    state = snapshot({ vodTitle: 'Video 1', playback: playback(600, 60) });
    callbacks.onStep = vi.fn();
    state.stepRange = { min: 0, max: 600 };
    osd.show();
    const step = container.querySelector<HTMLButtonElement>('[data-step="1"]')!;
    step.getBoundingClientRect = () => rect(100, 100, 72, 64);
    const click = () => step.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 120, clientY: 120 }));
    const press = () => step.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    press();
    vi.advanceTimersByTime(CONFIG.PLAYER.SEEK_STEP_HOLD * 2);
    document.dispatchEvent(new MouseEvent('mouseup'));
    click();
    vi.advanceTimersByTime(CONFIG.PLAYER.SEEK_STEP_HOLD);
    expect(vi.mocked(callbacks.onStep).mock.calls).toEqual([[1], [1]]);
    press();
    document.dispatchEvent(new MouseEvent('mouseup'));
    click();
    expect(callbacks.onStep).toHaveBeenCalledTimes(3);
    press();
    osd.hide();
    vi.advanceTimersByTime(CONFIG.PLAYER.SEEK_STEP_HOLD);
    expect(callbacks.onStep).toHaveBeenCalledTimes(3);
  });

  it('routes pointer seeks and control clicks through callbacks', () => {
    state = snapshot({
      playback: playback(120, 30),
      catchup: {
        start: 1_000_000,
        end: 1_000_120,
        title: 'Programme 1',
        description: '',
        icon: '',
      },
    });
    osd.show();

    const seekbar = container.querySelector('[data-seekbar]') as HTMLElement;
    seekbar.getBoundingClientRect = () => rect(100, 50, 400, 20);
    container.dispatchEvent(new MouseEvent('click', {
      bubbles: true,
      clientX: 400,
      clientY: 60,
    }));
    expect(callbacks.onSeekFraction).toHaveBeenCalledWith(0.75);

    const pause = container.querySelector('[data-playpause]') as HTMLElement;
    pause.getBoundingClientRect = () => rect(10, 10, 30, 30);
    container.dispatchEvent(new MouseEvent('click', {
      bubbles: true,
      clientX: 20,
      clientY: 20,
    }));
    expect(callbacks.onPauseToggle).toHaveBeenCalledOnce();

    const resync = container.querySelector('[data-resync]') as HTMLElement;
    resync.getBoundingClientRect = () => rect(600, 10, 30, 30);
    container.dispatchEvent(new MouseEvent('click', {
      bubbles: true,
      clientX: 610,
      clientY: 20,
    }));
    expect(callbacks.onResync).toHaveBeenCalledOnce();

    state = snapshot({
      playback: playback(120, 30),
      channel: null,
      vodTitle: 'Video 2',
      upNextSeconds: 5,
      upNext: { title: 'Video 2', detail: '', image: '', poster: true },
    });
    osd.render();
    const playNext = container.querySelector('[data-next-play]') as HTMLElement;
    playNext.getBoundingClientRect = () => rect(50, 100, 80, 30);
    container.dispatchEvent(new MouseEvent('click', {
      bubbles: true,
      clientX: 60,
      clientY: 110,
    }));
    expect(callbacks.onPlayNext).toHaveBeenCalledOnce();
  });

  it('reuses keyed programme icons and removes failed URLs until cleared', () => {
    state = snapshot({
      catchup: {
        start: 1_000_000,
        end: 1_000_120,
        title: 'Programme 1',
        description: '',
        icon: 'http://host/icon',
      },
    });
    osd.show();
    const first = container.querySelector('.osd-programme-icon');
    expect(first).not.toBeNull();

    osd.render();
    expect(container.querySelector('.osd-programme-icon')).toBe(first);

    first?.dispatchEvent(new Event('error'));
    expect(container.querySelector('.osd-programme-icon')).toBeNull();
    osd.render();
    expect(container.querySelector('.osd-programme-icon')).toBeNull();

    osd.clearFailedIcons();
    osd.render();
    expect(container.querySelector('.osd-programme-icon')).not.toBeNull();
  });

  it('shows Up next with its still, and starts the text at the edge without one', () => {
    const upNext = { title: 'Series One', detail: 'S1 E2 · Episode Two', image: 'http://host/still', poster: false };
    state = snapshot({ playback: playback(120, 30), channel: null, vodTitle: 'Series One — S1E2', upNextSeconds: 5, upNext });
    osd.show();
    const thumb = container.querySelector('.osd-next-episode-thumb');
    expect(thumb?.getAttribute('src')).toBe('http://host/still');
    expect(container.querySelector('.osd-next-episode-title')?.textContent).toBe('Series One');
    expect(container.querySelector('.osd-vod-detail')?.textContent).toBe('S1 E2 · Episode Two');
    expect(container.querySelector('.osd-next-episode')?.firstElementChild).toBe(thumb?.parentElement);

    thumb?.dispatchEvent(new Event('error'));
    expect(container.querySelector('.osd-next-episode-thumb')).toBeNull();
    expect(container.querySelector('.osd-next-episode')?.firstElementChild?.className)
      .toBe('osd-next-episode-body');

    state = { ...state, upNext: { title: 'Movie Two', detail: '', image: '', poster: true } };
    osd.render();
    expect(container.querySelector('.osd-next-episode-thumb')).toBeNull();
    expect(container.querySelector('.osd-vod-detail')).toBeNull();
  });
});

describe('PlayerOsd program translation', () => {
  let container: HTMLElement;
  let state: PlayerOsdSnapshot;
  let osd: PlayerOsd;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    StorageService.setLlmConfig(normalizeLlmConfig({ enabled: true, baseUrl: 'http://host/v1', model: 'm1' }));
    translateProgram.mockReset();
    translateProgram.mockResolvedValue({ title: 'Programm 1', description: 'Beschreibung 1' });
    container = document.createElement('div');
    container.innerHTML = '<div id="player-osd"></div>';
    document.body.appendChild(container);
    state = snapshot({ nowPlaying: PROGRAMME });
    osd = new PlayerOsd(container, {
      getSnapshot: () => state,
      canAutoReveal: () => true,
      canSeek: () => false,
      onSeekFraction: vi.fn(),
      onHoverFraction: vi.fn(),
      onPauseToggle: vi.fn(),
      onGoLive: vi.fn(),
      onResync: vi.fn(),
      onPlayNext: vi.fn(),
      onCancelNext: vi.fn(),
      onSkipEpisode: vi.fn(),
    });
  });

  afterEach(() => {
    resetProgramTranslationForTests();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  const title = () => container.querySelector('.osd-programme-title-text')?.textContent;
  const description = () => container.querySelector('.osd-description')?.textContent;
  const hint = () => container.querySelector('[data-osd-translate]')?.textContent?.trim();

  it('translates both visible programs on Green and restores both originals on Green again', async () => {
    translateProgram.mockResolvedValueOnce({ title: 'Programm 1', description: 'Beschreibung 1' })
      .mockResolvedValueOnce({ title: 'Programm 2', description: '' });
    state = snapshot({ nowPlaying: PROGRAMME, upcoming: { ...PROGRAMME, title: 'Programme 2' } });
    osd.show();
    const nextTime = container.querySelector('.osd-next-time')?.textContent;
    expect(hint()).toBe('Translate program info with AI');
    osd.toggleTranslation();
    expect(hint()).toBe('Show original');
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(translateProgram).toHaveBeenCalledWith({ title: 'Programme 1', description: 'Description 1' }, 'en', expect.anything());
    expect(title()).toBe('Programm 1');
    expect(description()).toBe('AI translation · Beschreibung 1');
    expect(container.querySelector('.osd-next-title')?.textContent).toContain('Programm 2');
    expect(container.querySelector('.osd-next-time')?.textContent).toBe(nextTime);

    osd.toggleTranslation();
    expect(title()).toBe('Programme 1');
    expect(description()).toBe('Description 1');
    expect(container.querySelector('.osd-next-title')?.textContent).toContain('Programme 2');
    expect(hint()).toBe('Translate program info with AI');
  });

  it('keeps the next program and its translation when DVR crosses a guide gap', async () => {
    state = snapshot({
      playback: playback(Infinity, 300),
      dvr: { start: 0, end: 600, length: 600, position: 300, fraction: 0.5, behindLive: 300, atLiveEdge: false },
      nowPlaying: { ...PROGRAMME, title: 'Earlier' },
      upcoming: PROGRAMME,
    });
    osd.show();
    state = { ...state, nowPlaying: null };
    osd.refreshProgress();
    expect(title()).toBeUndefined();
    expect(container.querySelector('.osd-next-title')?.textContent).toContain(PROGRAMME.title);
    expect(container.querySelector('.osd-next-time')?.textContent).toBe(formatTime(PROGRAMME.start));
    osd.toggleTranslation();
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(container.querySelector('.osd-next-title')?.textContent).toContain('Programm 1');
    expect(container.querySelector('.osd-dvr-behind')?.textContent).toBe('-5:00');
    state = { ...state, upcoming: { ...PROGRAMME, start: PROGRAMME.stop, title: 'Programme 2' } };
    osd.refreshProgress();
    expect(container.querySelector('.osd-next-title')?.textContent).toContain('Programme 2');
  });

  it('offers Green for the next title when the current program has no text', async () => {
    state = snapshot({ nowPlaying: { ...PROGRAMME, title: '', description: '' }, upcoming: PROGRAMME });
    osd.show();
    expect(hint()).toBe('Translate program info with AI');
    osd.toggleTranslation();
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(translateProgram).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.osd-next-title')?.textContent).toContain('Programm 1');
    expect(container.querySelector('.osd-next-title .ai-icon')).not.toBeNull();
    expect(container.querySelector('.osd-next .program-translation-label')).toBeNull();
  });

  it('shows progress and failure beside Next when it is the only translation target', async () => {
    state = snapshot({ nowPlaying: { ...PROGRAMME, title: '', description: '' }, upcoming: PROGRAMME });
    translateProgram.mockRejectedValueOnce(new Error('network'));
    const status = () => container.querySelector('.osd-next .program-translation-label')?.textContent;
    osd.show();
    osd.toggleTranslation();
    vi.advanceTimersByTime(TRANSLATION_DWELL_MS);
    expect(status()).toBe('Translating…');
    await vi.advanceTimersByTimeAsync(0);
    expect(status()).toBe('Translation failed');
    expect(container.querySelector('.osd-next-title')?.textContent).toContain('Programme 1');
    osd.toggleTranslation();
    expect(status()).toBeUndefined();
  });

  it('does not mark the next title when only its description was translated', async () => {
    state = snapshot({ nowPlaying: PROGRAMME, upcoming: { ...PROGRAMME, title: 'Programme 2' } });
    translateProgram.mockResolvedValueOnce({ title: 'Programm 1', description: 'Beschreibung 1' })
      .mockResolvedValueOnce({ title: 'Programme 2', description: 'Beschreibung 2' });
    osd.show();
    osd.toggleTranslation();
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(container.querySelector('.osd-next-title')?.textContent).toContain('Programme 2');
    expect(container.querySelector('.osd-next-title .ai-icon')).toBeNull();

    state = snapshot({ nowPlaying: state.upcoming });
    osd.render();
    expect(description()).toBe('AI translation · Beschreibung 2');
  });

  it('translates the next program only when catch-up shows it', async () => {
    state = snapshot({
      catchup: { start: 1_000_000, end: 1_000_120, title: 'Programme 2', description: '', icon: '' },
      upcoming: PROGRAMME,
    });
    osd.show();
    osd.toggleTranslation();
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(translateProgram).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.osd-next-title')).toBeNull();

    state = { ...state, catchupClock: true };
    osd.render();
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(container.querySelector('.osd-next-title')?.textContent).toContain('Programm 1');
  });

  it('takes a click on its hint', () => {
    osd.show();
    const button = container.querySelector('[data-osd-translate]') as HTMLElement;
    button.getBoundingClientRect = () => rect(700, 10, 120, 30);
    container.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 710, clientY: 20 }));
    expect(ProgramTranslation.active).toBe(true);
  });

  it('sends nothing for a program the info stopped showing before the focus rested', async () => {
    osd.show();
    osd.toggleTranslation();
    osd.hide();
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(translateProgram).not.toHaveBeenCalled();

    osd.show();
    state = snapshot({ nowPlaying: null });
    osd.render();
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(translateProgram).not.toHaveBeenCalled();
  });

  it('offers no translation for a channel a parental rule guards', () => {
    const protects = vi.spyOn(ParentalControlService, 'protects').mockReturnValue(true);
    try {
      osd.show();
      expect(hint()).toBeUndefined();
      osd.toggleTranslation();
      expect(ProgramTranslation.active).toBe(false);
    } finally {
      protects.mockRestore();
    }
  });

  it('neither shows cached translations nor sends new programs after tuning to a guarded channel', async () => {
    state = snapshot({ nowPlaying: PROGRAMME, upcoming: { ...PROGRAMME, title: 'Programme 2' } });
    osd.show();
    osd.toggleTranslation();
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(title()).toBe('Programm 1');
    expect(container.querySelector('.osd-next-title .ai-icon')).not.toBeNull();
    translateProgram.mockClear();

    const protects = vi.spyOn(ParentalControlService, 'protects').mockReturnValue(true);
    try {
      state = { ...state, channel: { ...CHANNEL, id: 'ch2' } };
      osd.render();
      expect(title()).toBe('Programme 1');
      expect(description()).toBe('Description 1');
      expect(container.querySelector('.osd-next-title')?.textContent).toContain('Programme 2');
      expect(container.querySelector('.ai-icon')).toBeNull();

      state = { ...state, nowPlaying: { ...PROGRAMME, title: 'Programme 3' }, upcoming: { ...PROGRAMME, title: 'Programme 4' } };
      osd.render();
      await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
      expect(ProgramTranslation.active).toBe(true);
      expect(translateProgram).not.toHaveBeenCalled();
    } finally {
      protects.mockRestore();
    }
  });

  it('leaves Green to the sidebar or menu while one is open', () => {
    let taken = true;
    osd = new PlayerOsd(container, {
      getSnapshot: () => state, canAutoReveal: () => true, canSeek: () => false,
      onSeekFraction: vi.fn(), onHoverFraction: vi.fn(), onPauseToggle: vi.fn(), onGoLive: vi.fn(),
      onResync: vi.fn(), onPlayNext: vi.fn(), onCancelNext: vi.fn(), onSkipEpisode: vi.fn(),
      colorKeysTaken: () => taken,
    });
    osd.show();
    expect(hint()).toBeUndefined();
    osd.toggleTranslation();
    expect(ProgramTranslation.active).toBe(false);

    taken = false;
    osd.render();
    expect(hint()).toBe('Translate program info with AI');
  });

  it('ignores Green on a movie-file channel, whose info shows no program', () => {
    state = snapshot({ nowPlaying: PROGRAMME, movieFile: true, playback: playback(120, 30) });
    osd.show();
    expect(hint()).toBeUndefined();
    osd.toggleTranslation();
    expect(ProgramTranslation.active).toBe(false);
  });

  it('shows how to turn translation off in info without a program', () => {
    state = snapshot({ nowPlaying: null });
    osd.show();
    expect(hint()).toBeUndefined();
    ProgramTranslation.toggle();
    osd.render();
    expect(hint()).toBe('Show original');
    osd.toggleTranslation();
    expect(ProgramTranslation.active).toBe(false);
    expect(hint()).toBeUndefined();

    ProgramTranslation.toggle();
    state = snapshot({ channel: null, vodTitle: 'Video 1', playback: playback(120, 30) });
    osd.render();
    expect(hint()).toBe('Show original');
  });

  it.each(['keys', 'pointer'])('recovers %s focus when Show original disappears during VOD', input => {
    const scope = Focus.register({ id: 'view.player', root: container, defaultKey: () => null });
    Focus.setBase(() => scope);
    try {
      ProgramTranslation.toggle();
      state = snapshot({ channel: null, vodTitle: 'Video 1', playback: playback(120, 30),
        stepRange: { min: 0, max: 120 } });
      osd.show();
      if (input === 'keys') {
        for (const action of ['down', 'right', 'right'] as const) osd.handleControlKey(action, true);
      } else {
        container.querySelector('[data-osd-translate]')!.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      }
      expect(scope.focusKey).toBe('osd-translate');
      if (input === 'keys') osd.handleControlKey('select', true);
      else osd.toggleTranslation();
      expect(hint()).toBeUndefined();
      expect(scope.focusKey).toBe(input === 'keys' ? 'playpause' : null);
      if (input === 'keys') {
        expect(osd.handleControlKey('right', true)).toBe(true);
        expect(scope.focusKey).toBe('step:1');
      }
    } finally {
      Focus.uninstall();
    }
  });

  it('offers no translation for a program without a title or description', () => {
    state = snapshot({ nowPlaying: { ...PROGRAMME, title: '', description: '' } });
    osd.show();
    expect(hint()).toBeUndefined();
    osd.toggleTranslation();
    expect(ProgramTranslation.active).toBe(false);
  });

  it('labels a program without a description in its title line', async () => {
    translateProgram.mockResolvedValue({ title: 'Programm 1', description: '' });
    state = snapshot({ nowPlaying: { ...PROGRAMME, description: '' } });
    osd.show();
    osd.toggleTranslation();
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(title()).toBe('Programm 1');
    const row = Array.from(container.querySelector('.osd-programme-title')!.children).map(child => child.className);
    expect(row).toEqual(['osd-programme-title-text', 'program-translation-label is-title']);
    expect(container.querySelector('.osd-programme-title .program-translation-label')?.textContent).toBe('AI translation');
    expect(container.querySelector('.osd-description')).toBeNull();
  });

  it('keeps translation in the tools row for live and catch-up', () => {
    const titleRow = () => {
      const row = container.querySelector('.osd-programme-title')!;
      return {
        children: Array.from(row.children).map(child => child.className),
        title: row.querySelector('.osd-programme-title-text')?.textContent,
        hint: container.querySelector('.osd-tools [data-osd-translate]')?.textContent?.trim(),
      };
    };
    osd.show();
    expect(titleRow()).toEqual({
      children: ['osd-programme-title-text'],
      title: 'Programme 1',
      hint: 'Translate program info with AI',
    });
    expect(container.querySelector('.osd-programme-time [data-osd-translate]')).toBeNull();

    state = snapshot({
      playback: playback(120, 30),
      catchup: { start: 1_000_000, end: 1_000_120, title: 'Programme 2', description: 'Description 2', icon: '' },
    });
    osd.render();
    expect(titleRow()).toEqual({
      children: ['osd-programme-title-text'],
      title: 'Programme 2',
      hint: 'Translate program info with AI',
    });
  });

  it('offers nothing and ignores Green while hidden or without AI', () => {
    osd.toggleTranslation();
    expect(ProgramTranslation.active).toBe(false);

    StorageService.setLlmConfig(normalizeLlmConfig({ enabled: false, baseUrl: 'http://host/v1', model: 'm1' }));
    osd.show();
    expect(hint()).toBeUndefined();
    osd.toggleTranslation();
    expect(ProgramTranslation.active).toBe(false);
  });
});

describe('PlayerOsd episode skips', () => {
  it('flanks play/pause with skips for an episode, disabled at the series\' ends', () => {
    const container = document.createElement('div');
    container.innerHTML = '<div id="player-osd"></div>';
    document.body.appendChild(container);
    let state = snapshot({ playback: playback(120, 30), channel: null, vodTitle: 'Video 1',
      episodeNav: { previous: false, next: true } });
    const onSkipEpisode = vi.fn();
    const osd = new PlayerOsd(container, {
      getSnapshot: () => state, canAutoReveal: () => true, canSeek: () => true,
      onSeekFraction: vi.fn(), onHoverFraction: vi.fn(), onPauseToggle: vi.fn(), onGoLive: vi.fn(), onResync: vi.fn(),
      onPlayNext: vi.fn(), onCancelNext: vi.fn(), onSkipEpisode,
    });
    osd.show();
    const row = Array.from(container.querySelectorAll('.osd-transport > button')).map(b => b.getAttribute('data-key'));
    expect(row).toEqual(['episode:-1', 'step:-1', 'playpause', 'step:1', 'episode:1']);
    const previous = container.querySelector<HTMLElement>('[data-skip-episode="-1"]')!;
    const next = container.querySelector<HTMLElement>('[data-skip-episode="1"]')!;
    expect(previous.hasAttribute('disabled')).toBe(true);
    expect(next.getAttribute('aria-label')).toBe('Next episode');

    previous.getBoundingClientRect = () => rect(10, 10, 30, 30);
    next.getBoundingClientRect = () => rect(90, 10, 30, 30);
    container.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 20, clientY: 20 }));
    expect(onSkipEpisode).not.toHaveBeenCalled();
    container.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 20 }));
    expect(onSkipEpisode).toHaveBeenCalledWith(1);

    state = { ...state, episodeNav: null };
    osd.render();
    expect(container.querySelector('[data-skip-episode]')).toBeNull();
    container.remove();
  });
});

describe('PlayerOsd VOD heading', () => {
  it('puts an episode\'s "S1 E2 · Title" under its series, and a movie on one line', () => {
    const container = document.createElement('div');
    container.innerHTML = '<div id="player-osd"></div>';
    document.body.appendChild(container);
    let state = snapshot({ playback: playback(120, 30), channel: null,
      vodTitle: 'Series One', vodDetail: 'S1 E2 · Episode Two' });
    const osd = new PlayerOsd(container, {
      getSnapshot: () => state, canAutoReveal: () => true, canSeek: () => true,
      onSeekFraction: vi.fn(), onHoverFraction: vi.fn(), onPauseToggle: vi.fn(), onGoLive: vi.fn(), onResync: vi.fn(),
      onPlayNext: vi.fn(), onCancelNext: vi.fn(), onSkipEpisode: vi.fn(),
    });
    osd.show();
    expect(container.querySelector('.osd-channel-name')?.textContent).toBe('Series One');
    expect(container.querySelector('.osd-channel + .osd-vod-detail')?.textContent).toBe('S1 E2 · Episode Two');
    state = { ...state, vodTitle: 'Movie One', vodDetail: '' };
    osd.render();
    expect(container.querySelector('.osd-vod-detail')).toBeNull();
    container.remove();
  });
});

describe('upNextCard', () => {
  const item = (over: Partial<VodQueueItem> = {}): VodQueueItem => ({
    url: 'http://host/e2.mp4', title: 'Series One — S1E2 — Episode Two', poster: 'http://host/still',
    accountId: 'x1', itemId: 'e2', kind: 'episode', subtitles: [], ...over,
  });

  it('heads a playing episode the way its up-next card does', () => {
    const episode = item({
      searchMeta: { season: 1, episode: 2 }, episodeTitle: 'Episode Two',
      watchlistOwner: { kind: 'series', itemId: 's1', name: 'Series One' },
    });
    expect(vodHeading(episode)).toEqual({ title: 'Series One', detail: 'S1 E2 · Episode Two' });
    expect(vodHeading(item({ kind: 'vod', title: 'Movie Two' }))).toEqual({ title: 'Movie Two', detail: '' });
  });

  it('recovers the episode title from the label of an item saved without it', () => {
    const owner = { kind: 'series' as const, itemId: 's1', name: 'Series One' };
    expect(vodHeading(item({ searchMeta: { season: 1, episode: 2 }, watchlistOwner: owner })).detail)
      .toBe('S1 E2 · Episode Two');
    expect(vodHeading(item({ title: 'Series One — S1E2', searchMeta: { season: 1, episode: 2 }, watchlistOwner: owner })).detail)
      .toBe('S1 E2');
  });

  it('splits an episode into its series and "S1 E2 · Title"', () => {
    expect(upNextCard(item({
      searchMeta: { season: 1, episode: 2 }, episodeTitle: 'Episode Two',
      watchlistOwner: { kind: 'series', itemId: 's1', name: 'Series One' },
    }))).toEqual({ title: 'Series One', detail: 'S1 E2 · Episode Two', image: 'http://host/still', poster: false });
    expect(upNextCard(item({
      title: 'Series One — S1E2',
      searchMeta: { season: 1, episode: 2 },
      watchlistOwner: { kind: 'series', itemId: 's1', name: 'Series One' },
    })).detail).toBe('S1 E2');
  });

  it('keeps the whole label of an item saved without its series name, and a movie\'s poster', () => {
    expect(upNextCard(item({ watchlistOwner: { kind: 'series', itemId: 's1' } })))
      .toEqual({ title: 'Series One — S1E2 — Episode Two', detail: '', image: 'http://host/still', poster: false });
    expect(upNextCard(item({ kind: 'vod', title: 'Movie Two' })).poster).toBe(true);
    expect(upNextCard(item({
      poster: 'http://host/series', watchlistOwner: { kind: 'series', itemId: 's1', poster: 'http://host/series' },
    })).poster).toBe(true);
  });
});
