// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { StallWatchdog, type StallProbe, type StallWatchdogOptions } from './stall-watchdog';

// A scriptable probe: each call returns the next state, repeating the last one
// once the script is exhausted (a stream that stays in its final state).
function scriptedProbe(states: StallProbe[]): () => StallProbe {
  let i = 0;
  return () => states[Math.min(i++, states.length - 1)];
}

const playing = (t: number, readyState = 4): StallProbe =>
  ({ currentTime: t, readyState, networkState: 2, paused: false, seeking: false });
const frozen = (t: number, readyState = 1): StallProbe =>
  ({ currentTime: t, readyState, networkState: 2, paused: false, seeking: false });

const OPTS = { pollMs: 1000, freezeTicks: 3, maxReloads: 2 };

let onReload: Mock<StallWatchdogOptions['onReload']>;
let onEscalate: Mock<StallWatchdogOptions['onEscalate']>;

beforeEach(() => {
  vi.useFakeTimers();
  onReload = vi.fn<StallWatchdogOptions['onReload']>();
  onEscalate = vi.fn<StallWatchdogOptions['onEscalate']>();
});
afterEach(() => { vi.useRealTimers(); });

function run(probe: () => StallProbe, ticks: number): StallWatchdog {
  const wd = new StallWatchdog({ probe, onReload, onEscalate, ...OPTS });
  wd.start();
  vi.advanceTimersByTime(OPTS.pollMs * ticks);
  return wd;
}

describe('StallWatchdog', () => {
  it('does nothing while currentTime keeps advancing', () => {
    run(scriptedProbe([playing(1), playing(2), playing(3), playing(4), playing(5)]), 5);
    expect(onReload).not.toHaveBeenCalled();
    expect(onEscalate).not.toHaveBeenCalled();
  });

  it('reloads once after freezeTicks frozen ticks, no escalate', () => {
    // advance once to baseline, then freeze at 5
    run(scriptedProbe([playing(5), frozen(5), frozen(5), frozen(5)]), 4);
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(onEscalate).not.toHaveBeenCalled();
  });

  it('refills the reload budget after recovery', () => {
    const wd = new StallWatchdog({
      probe: scriptedProbe([
        playing(5), frozen(5), frozen(5), frozen(5),  // -> reload #1 (reloadCount=1)
        playing(0, 4), playing(1), playing(2),         // recovered: time advances from reset baseline
        frozen(2, 1), frozen(2, 1), frozen(2, 1),      // freezes again -> should reload, NOT escalate
      ]),
      onReload, onEscalate, ...OPTS,
    });
    wd.start();
    vi.advanceTimersByTime(OPTS.pollMs * 10);
    expect(onReload).toHaveBeenCalledTimes(2);
    expect(onEscalate).not.toHaveBeenCalled();
  });

  it('escalates after maxReloads, then stops polling', () => {
    // Dead stream: probe stays frozen forever (onReload is a no-op spy).
    run(scriptedProbe([playing(5), frozen(5)]), 20);
    expect(onReload).toHaveBeenCalledTimes(OPTS.maxReloads);
    expect(onEscalate).toHaveBeenCalledTimes(1);
    onReload.mockClear();
    onEscalate.mockClear();
    vi.advanceTimersByTime(OPTS.pollMs * 20); // stopped after escalate
    expect(onReload).not.toHaveBeenCalled();
    expect(onEscalate).not.toHaveBeenCalled();
  });

  it('treats paused as not-a-stall', () => {
    const paused = { currentTime: 5, readyState: 1, networkState: 2, paused: true, seeking: false };
    run(scriptedProbe([playing(5), paused]), 20);
    expect(onReload).not.toHaveBeenCalled();
    expect(onEscalate).not.toHaveBeenCalled();
  });

  it.each([
    { ...frozen(5), seeking: true },
    { ...frozen(5, 4), seeking: true },
    frozen(5, 4),
  ])('bounds a freeze with seeking=$seeking readyState=$readyState', state => {
    run(() => state, 2 * OPTS.freezeTicks);
    expect(onReload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(OPTS.pollMs);
    expect(onReload).toHaveBeenCalledWith(expect.objectContaining({
      probe: state, frozenMs: 2 * OPTS.freezeTicks * OPTS.pollMs, reloadCount: 1,
    }));
  });

  it('gives each new seek target its own window, including backward seeks', () => {
    let time = 50;
    run(() => ({ ...playing(time), seeking: true }), 2 * OPTS.freezeTicks);
    time = 20;
    vi.advanceTimersByTime(OPTS.pollMs * 2 * OPTS.freezeTicks);
    expect(onReload).not.toHaveBeenCalled();
  });

  it('stop() halts polling', () => {
    const wd = run(scriptedProbe([playing(5), frozen(5)]), 1);
    wd.stop();
    vi.advanceTimersByTime(OPTS.pollMs * 20);
    expect(onReload).not.toHaveBeenCalled();
    expect(onEscalate).not.toHaveBeenCalled();
  });

  it('reports the frozen media state and recovery attempt', () => {
    run(scriptedProbe([playing(5), frozen(5), frozen(5), frozen(5)]), 4);
    expect(onReload).toHaveBeenCalledWith({
      probe: frozen(5),
      frozenMs: 3000,
      reloadCount: 1,
      maxReloads: 2,
      cause: 'stall',
    });
  });

  it('shares the retry budget across errors and stalls without counting while paused', () => {
    const wd = new StallWatchdog({
      probe: () => frozen(0),
      onReload, onEscalate, ...OPTS,
    });
    wd.start();
    wd.pause();
    vi.advanceTimersByTime(OPTS.pollMs * 20);
    expect(onReload).not.toHaveBeenCalled();

    expect(wd.recoverFromError()).toBe(true);
    expect(onReload).toHaveBeenCalledWith(expect.objectContaining({
      cause: 'error', reloadCount: 1, maxReloads: 2,
    }));
    wd.resume();
    vi.advanceTimersByTime(OPTS.pollMs * OPTS.freezeTicks);
    expect(onReload).toHaveBeenCalledWith(expect.objectContaining({
      cause: 'stall', reloadCount: 2,
    }));

    wd.pause();
    expect(wd.recoverFromError()).toBe(false);
    expect(onEscalate).toHaveBeenCalledOnce();
    expect(onEscalate).toHaveBeenCalledWith(expect.objectContaining({
      cause: 'error', reloadCount: 2,
    }));
  });

  it('refills the error budget only after forward progress, not after a reload baseline', () => {
    let time = 8;
    const wd = new StallWatchdog({
      probe: () => playing(time), onReload, onEscalate, ...OPTS,
    });
    wd.start(false, 1);
    wd.pause();
    expect(wd.recoverFromError()).toBe(true);
    time = 0;
    wd.resume();
    expect(wd.observeProgress(time)).toBe(false);
    expect(wd.recoverFromError()).toBe(false);

    wd.start(false, 1);
    wd.pause();
    expect(wd.recoverFromError()).toBe(true);
    time = 0;
    wd.resume();
    time = 1;
    expect(wd.observeProgress(time)).toBe(true);
    expect(wd.recoverFromError()).toBe(true);
  });

  it('keeps a restarting onEscalate\'s watchdog alive (escalation must not kill the next channel)', () => {
    // Production wiring: onEscalate -> channelUp -> play -> stop()+start(). Model
    // that by having onEscalate restart THIS watchdog and point it at a fresh,
    // also-frozen stream. The restarted timer must survive and detect the freeze.
    let probeState = frozen(5);
    let escalated = 0;
    const reload = vi.fn();
    const wd = new StallWatchdog({
      probe: () => probeState,
      onReload: reload,
      onEscalate: () => {
        escalated++;
        wd.start();             // next channel's fresh watchdog
        probeState = frozen(0); // next channel is frozen from the start
      },
      ...OPTS,
    });
    wd.start();
    vi.advanceTimersByTime(OPTS.pollMs * 11); // channel 1: reload, reload, escalate
    expect(escalated).toBe(1);
    const reloadsAtEscalation = reload.mock.calls.length;
    vi.advanceTimersByTime(OPTS.pollMs * 5);  // channel 2 freeze must be detected
    expect(reload.mock.calls.length).toBeGreaterThan(reloadsAtEscalation);
    expect(escalated).toBe(1);
  });

  it('keeps reloading without escalating when maxReloads is Infinity', () => {
    const wd = new StallWatchdog({
      probe: () => frozen(0),
      onReload, onEscalate, ...OPTS,
    });
    wd.start(false, Infinity);
    for (let i = 1; i <= 8; i++) {
      expect(wd.hasReloadBudget()).toBe(true);
      expect(wd.currentReloadCount()).toBe(i - 1);
      expect(wd.recoverFromError()).toBe(true);
      expect(wd.currentReloadCount()).toBe(i);
    }
    expect(onReload).toHaveBeenCalledTimes(8);
    expect(onEscalate).not.toHaveBeenCalled();

    expect(wd.observeProgress(1)).toBe(true);
    expect(wd.currentReloadCount()).toBe(0);
  });

  it('requires continuous forward progress before resetting reloadCount when stableMs is set', () => {
    const wd = new StallWatchdog({
      probe: () => frozen(0),
      onReload, onEscalate, ...OPTS,
      stableMs: 10000,
    });
    wd.start(false, Infinity);
    expect(wd.recoverFromError()).toBe(true);
    expect(wd.currentReloadCount()).toBe(1);

    // A 9s gap (e.g. pause or freeze) restarts the stability window instead of counting as progress.
    expect(wd.observeProgress(1)).toBe(true);
    vi.advanceTimersByTime(9000);
    expect(wd.observeProgress(2)).toBe(true);
    expect(wd.currentReloadCount()).toBe(1);

    // Continuous 1s steps for 9s still hold reloadCount; the 10th second resets it.
    let t = 2;
    for (let i = 0; i < 9; i++) {
      vi.advanceTimersByTime(1000);
      expect(wd.observeProgress(++t)).toBe(true);
      expect(wd.currentReloadCount()).toBe(1);
    }
    vi.advanceTimersByTime(1000);
    expect(wd.observeProgress(++t)).toBe(true);
    expect(wd.currentReloadCount()).toBe(0);
  });

  it('keeps the stability window across buffered watchdog ticks between timeupdates', () => {
    let time = 0;
    let ready = 4;
    const wd = new StallWatchdog({
      probe: () => playing(time, ready),
      onReload, onEscalate,
      pollMs: 2000,
      freezeTicks: 5,
      maxReloads: Infinity,
      stableMs: 10000,
    });
    wd.start(true, Infinity);
    expect(wd.recoverFromError()).toBe(true);
    expect(wd.currentReloadCount()).toBe(1);
    wd.resume();

    // timeupdate advances time right before each 2s poll tick so tick() sees
    // currentTime === lastTime with readyState=4; the 10s window must still complete.
    for (let i = 1; i <= 6; i++) {
      time = i * 2;
      expect(wd.observeProgress(time)).toBe(true);
      vi.advanceTimersByTime(2000);
    }
    expect(wd.currentReloadCount()).toBe(0);

    // An unbuffered freeze tick (readyState < 3) clears the stability window.
    expect(wd.recoverFromError()).toBe(true);
    expect(wd.currentReloadCount()).toBe(1);
    wd.resume();
    time = 100;
    expect(wd.observeProgress(time)).toBe(true);
    ready = 1;
    vi.advanceTimersByTime(2000);
    ready = 4;
    for (let i = 1; i <= 4; i++) {
      time += 2;
      expect(wd.observeProgress(time)).toBe(true);
      vi.advanceTimersByTime(2000);
    }
    expect(wd.currentReloadCount()).toBe(1);
  });
});
