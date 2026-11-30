import { describe, expect, it, vi } from 'vitest';
import type { LunaCall, LunaReply } from '../palmbus';
import { createVolumeControl } from './audio';

describe('createVolumeControl', () => {
  function fakeCall(replies: Record<string, LunaReply>): { call: LunaCall; calls: Array<[string, unknown]> } {
    const calls: Array<[string, unknown]> = [];
    const call: LunaCall = (uri, payload, done) => {
      calls.push([uri, payload]);
      const method = uri.slice(uri.lastIndexOf('/') + 1);
      done(replies[method] ?? { returnValue: false });
      return () => {};
    };
    return { call, calls };
  }

  it('changes the volume, then reports the new level', () => {
    const { call, calls } = fakeCall({
      volumeUp: { returnValue: true },
      getVolume: { returnValue: true, volume: 10, muted: false } as LunaReply,
    });
    const done = vi.fn();
    createVolumeControl(call).apply('up', done);
    expect(calls.map(([uri]) => uri)).toEqual([
      'luna://com.webos.audio/volumeUp',
      'luna://com.webos.audio/getVolume',
    ]);
    expect(done).toHaveBeenCalledWith({ available: true, volume: 10, muted: false });
  });

  it('mutes through setMuted', () => {
    const { call, calls } = fakeCall({
      setMuted: { returnValue: true },
      getVolume: { returnValue: true, volume: 10, muted: true } as LunaReply,
    });
    createVolumeControl(call).apply('mute', () => {});
    expect(calls[0]).toEqual(['luna://com.webos.audio/setMuted', { muted: true }]);
  });

  it('reports a change that took as available even when the level cannot be read', () => {
    const { call } = fakeCall({ volumeUp: { returnValue: true }, getVolume: { returnValue: false } });
    const done = vi.fn();
    createVolumeControl(call).apply('up', done);
    expect(done).toHaveBeenCalledWith({ available: true, volume: null, muted: null });
  });

  it('knows the mute state a press set when the level cannot be read', () => {
    const { call } = fakeCall({ setMuted: { returnValue: true }, getVolume: { returnValue: false } });
    const done = vi.fn();
    createVolumeControl(call).apply('mute', done);
    createVolumeControl(call).apply('unmute', done);
    expect(done.mock.calls).toEqual([
      [{ available: true, volume: null, muted: true }],
      [{ available: true, volume: null, muted: false }],
    ]);
  });

  it('is unavailable without a bus handle or when the TV refuses it', () => {
    const none = vi.fn();
    createVolumeControl(null).apply('down', none);
    expect(none).toHaveBeenCalledWith({ available: false, volume: null, muted: null });

    const refused = vi.fn();
    createVolumeControl(fakeCall({}).call).apply('down', refused);
    expect(refused).toHaveBeenCalledWith({ available: false, volume: null, muted: null });
  });

  it('gives up on a call that never answers', () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const silent: LunaCall = () => cancel;
      const done = vi.fn();
      createVolumeControl(silent).status(done);
      vi.advanceTimersByTime(3000);
      expect(cancel).toHaveBeenCalled();
      expect(done).toHaveBeenCalledWith({ available: false, volume: null, muted: null });
    } finally {
      vi.useRealTimers();
    }
  });
});
