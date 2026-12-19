// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../config';
import { NativeAudioInfo } from './native-audio-info';

class Bridge {
  static requests: Bridge[] = [];
  onservicecallback: ((message: string) => void) | null = null;
  cancel = vi.fn();
  call(): void { Bridge.requests.push(this); }
}

describe('NativeAudioInfo', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('PalmServiceBridge', Bridge);
    Bridge.requests = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const source = JSON.stringify({ sourceInfo: { programInfo: [{ audioTrackInfo: [
    { codec: 'ac3', channels: 6 }, { codec: 'aac', channels: 0 },
  ] }] } });
  const tick = () => vi.advanceTimersByTime(CONFIG.PLAYER.NATIVE_AUDIO_POLL_MS);

  it('ignores provisional callbacks, unsubscribes at sourceInfo and follows the enabled track', () => {
    const video = Object.assign(document.createElement('video'), { mediaId: 'm0' });
    const tracks = [{ enabled: true }, { enabled: false }];
    Object.defineProperty(video, 'audioTracks', { value: tracks });
    const info = new NativeAudioInfo();
    const changed = vi.fn<() => void>();
    info.watch(video, changed);
    tick();
    expect(Bridge.requests).toHaveLength(0);
    video.mediaId = 'm1';
    tick();
    const stale = Bridge.requests[0].onservicecallback!;
    video.mediaId = 'm2';
    stale(source);
    tick();
    expect(Bridge.requests[0].cancel).toHaveBeenCalledOnce();
    expect(changed).not.toHaveBeenCalled();
    Bridge.requests[1].onservicecallback!(source);
    expect(Bridge.requests[1].cancel).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledOnce();
    expect(info.current(video)).toMatchObject({ codec: 'ac3', channels: 6 });
    tracks[0].enabled = false;
    tracks[1].enabled = true;
    expect(info.current(video)?.codec).toBe('aac');
    expect(info.current(video)?.channels).toBeUndefined();
    tracks.shift();
    expect(info.current(video)).toBeUndefined();
    info.reset();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('replaces metadata when the provisional ID answers before the final ID appears', () => {
    const video = Object.assign(document.createElement('video'), { mediaId: '' });
    Object.defineProperty(video, 'audioTracks', { value: [{ enabled: true }, { enabled: false }] });
    const info = new NativeAudioInfo();
    const changed = vi.fn<() => void>();
    info.watch(video, changed);
    video.mediaId = 'm1';
    tick();
    const first = Bridge.requests[0].onservicecallback!;
    first(source);
    expect(info.current(video)?.channels).toBe(6);
    expect(Bridge.requests[0].cancel).toHaveBeenCalledOnce();
    video.mediaId = 'm2';
    tick();
    expect(Bridge.requests).toHaveLength(2);
    first(source);
    expect(info.current(video)).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(2);
    Bridge.requests[1].onservicecallback!(JSON.stringify({ sourceInfo: { programInfo: [{
      audioTrackInfo: [{ codec: 'aac', channels: 8 }, { codec: 'ac3', channels: 6 }],
    }] } }));
    expect(info.current(video)?.channels).toBe(8);
    expect(changed).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(CONFIG.PLAYER.NATIVE_AUDIO_TIMEOUT_MS);
    expect(vi.getTimerCount()).toBe(0);
    expect(info.current(video)?.channels).toBe(8);
  });

  it('uses a lone UMS track without the native API but not after the last track is removed', () => {
    const video = Object.assign(document.createElement('video'), { mediaId: '' });
    Object.defineProperty(video, 'audioTracks', { configurable: true, value: undefined });
    const info = new NativeAudioInfo();
    info.watch(video, vi.fn<() => void>());
    video.mediaId = 'm1';
    tick();
    const track = { codec: 'ac3', channels: 6 };
    Bridge.requests[0].onservicecallback!(JSON.stringify({
      sourceInfo: { programInfo: [{ audioTrackInfo: [track] }] },
    }));
    expect(info.current(video)).toMatchObject(track);

    const tracks = [{ enabled: true }];
    Object.defineProperty(video, 'audioTracks', { value: tracks });
    expect(info.current(video)).toMatchObject(track);
    tracks.pop();
    expect(info.current(video)).toBeUndefined();
  });

  it('cancels missing metadata on timeout or teardown and ignores late results', () => {
    const video = Object.assign(document.createElement('video'), { mediaId: '' });
    const info = new NativeAudioInfo();
    const changed = vi.fn<() => void>();
    info.watch(video, changed);
    video.mediaId = 'm1';
    vi.advanceTimersByTime(CONFIG.PLAYER.NATIVE_AUDIO_TIMEOUT_MS);
    expect(Bridge.requests[0].cancel).toHaveBeenCalledOnce();
    info.watch(video, changed);
    video.mediaId = 'm2';
    tick();
    const late = Bridge.requests[1].onservicecallback!;
    info.reset();
    late(source);
    expect(Bridge.requests[1].cancel).toHaveBeenCalledOnce();
    expect(changed).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
