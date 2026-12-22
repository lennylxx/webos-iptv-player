import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ForcedSubtitles } from './forced-subtitles';
import type { ProgressiveCueSource } from './vod-subtitles';
import type { VttCue } from '../utils/webvtt';

class FakeVTTCue {
  constructor(public startTime: number, public endTime: number, public text: string) {}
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

function fakeSource(loaded: VttCue[] = []) {
  const listeners = new Set<(added: VttCue[]) => void>();
  const source = {
    loaded,
    done: new Promise<VttCue[]>(() => {}),
    subscribe: vi.fn((listener: (added: VttCue[]) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }),
    focus: vi.fn<(time: number) => void>(),
    advance: vi.fn<(time: number) => void>(),
    pause: vi.fn<() => void>(),
  };
  return {
    source: source as ProgressiveCueSource & typeof source,
    emit: (cue: VttCue) => {
      loaded.push(cue);
      listeners.forEach(listener => listener([cue]));
    },
    listeners,
  };
}

let track: ReturnType<typeof fakeTrack>;
let video: HTMLVideoElement;
let handlers: Record<string, () => void>;
let forced: ForcedSubtitles;

beforeEach(() => {
  vi.stubGlobal('VTTCue', FakeVTTCue);
  track = fakeTrack();
  handlers = {};
  video = {
    currentTime: 30,
    addTextTrack: vi.fn(() => track),
    addEventListener: vi.fn((type: string, fn: () => void) => { handlers[type] = fn; }),
    removeEventListener: vi.fn((type: string) => { delete handlers[type]; }),
  } as unknown as HTMLVideoElement;
  forced = new ForcedSubtitles();
});

const texts = () => track.cues.map(cue => cue.text);

describe('ForcedSubtitles', () => {
  it('shows its cues as they load, from the playback position on the cue clock', () => {
    const sign = fakeSource([{ start: 31, end: 33, text: 'Sign 1' }]);
    forced.setOffset(10);

    forced.show(video, sign.source, null, 'l1');
    sign.emit({ start: 40, end: 42, text: 'Sign 2' });

    expect(track.mode).toBe('showing');
    expect(texts()).toEqual(['Sign 1', 'Sign 2']);
    expect(sign.source.focus).toHaveBeenCalledWith(20);
    (video as { currentTime: number }).currentTime = 90;
    handlers.timeupdate();
    expect(sign.source.advance).toHaveBeenLastCalledWith(80);
    handlers.seeking();
    expect(sign.source.focus).toHaveBeenLastCalledWith(80);
  });

  it('leaves out a line the chosen track also has, whichever loads first', () => {
    const full = fakeSource([{ start: 10, end: 12, text: '<i>Sign 1</i>' }]);
    const sign = fakeSource([{ start: 10.5, end: 11.5, text: 'sign  1' }, { start: 20, end: 21, text: 'Sign 2' }]);

    forced.show(video, sign.source, full.source, 'l1');
    expect(texts()).toEqual(['Sign 2']);

    full.emit({ start: 19.8, end: 22, text: 'Sign 2' });
    expect(texts()).toEqual([]);
    full.emit({ start: 50, end: 52, text: 'Other' });
    expect(texts()).toEqual([]);
  });

  it('keeps a line the chosen track says differently', () => {
    const full = fakeSource([{ start: 10, end: 12, text: 'Line 1' }]);
    const sign = fakeSource([{ start: 10, end: 12, text: 'Sign 1' }]);

    forced.show(video, sign.source, full.source, 'l1');

    expect(texts()).toEqual(['Sign 1']);
  });

  it('pauses its source and stops listening when hidden', () => {
    const full = fakeSource();
    const sign = fakeSource([{ start: 10, end: 12, text: 'Sign 1' }]);
    forced.show(video, sign.source, full.source, 'l1');

    forced.hide();

    expect(sign.source.pause).toHaveBeenCalled();
    expect(sign.listeners.size).toBe(0);
    expect(full.listeners.size).toBe(0);
    expect(handlers).toEqual({});
    expect(track.mode).toBe('disabled');
    expect(forced.shown).toBeNull();
  });

  it('owns only its own track', () => {
    const sign = fakeSource();
    forced.show(video, sign.source, null, 'l1');
    expect(forced.owns(track as unknown as TextTrack)).toBe(true);
    expect(forced.owns(fakeTrack() as unknown as TextTrack)).toBe(false);
  });
});
