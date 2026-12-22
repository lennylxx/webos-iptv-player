import { afterEach, describe, expect, it, vi } from 'vitest';
import { AFTER_LEAVE_SCENARIOS, type AfterLeaveIo, type AfterLeaveScenario, afterLeaveScenarios, runAfterLeaveBenchmark } from './after-leave.ts';
import { afterLeaveStep, readServicePort, servicePortOrder, setPhoneRemoteProbe, watchPhoneLinger, endPhoneLingerWatch } from '../probes/after-leave.ts';
import { installAfterLeaveGuideFixture, staleSearchCatalogRecords } from '../fixtures/after-leave.ts';
import { summarizeAfterLeave } from '../metrics/after-leave.ts';

const MIB = 1_048_576;
const sample = (pageMiB: number, workerMiB: number, workers: number) => ({
  pageBytes: pageMiB * MIB,
  workerBytes: workerMiB * MIB,
  workers,
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('phone linger watch', () => {
  function phone() {
    vi.useFakeTimers();
    const page = { setTimeout, clearTimeout, clearInterval };
    vi.stubGlobal('window', page);
    watchPhoneLinger(30_000);
    return {
      lingerTimer: null as ReturnType<typeof setTimeout> | null,
      users: 0,
      close: vi.fn<() => void>(),
      arm() {
        this.lingerTimer = page.setTimeout(() => {
          this.lingerTimer = null;
          if (!this.users) this.close();
        }, 30_000);
      },
    };
  }

  it('advances only the final live callback once, leaving equal deadlines alone', () => {
    const session = phone();
    const deadline = vi.fn<() => void>();
    window.setTimeout(deadline, 30_000);
    session.arm();
    window.clearTimeout(session.lingerTimer!);
    session.arm();
    expect(session.close).not.toHaveBeenCalled();
    expect(endPhoneLingerWatch(true)).toBe(true);
    expect(session.close).toHaveBeenCalledOnce();
    expect(deadline).not.toHaveBeenCalled();
    expect(window.setTimeout).toBe(setTimeout);
    vi.advanceTimersByTime(30_000);
    expect(session.close).toHaveBeenCalledOnce();
    expect(deadline).toHaveBeenCalledOnce();
  });

  it('leaves ambiguous, canceled or already fired timeouts on the conservative path', () => {
    const session = phone();
    session.arm();
    session.arm();
    expect(endPhoneLingerWatch(true)).toBe(false);
    expect(session.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(session.close).toHaveBeenCalledTimes(2);
    watchPhoneLinger(30_000);
    session.arm();
    window.clearTimeout(session.lingerTimer!);
    expect(endPhoneLingerWatch(true)).toBe(false);
    watchPhoneLinger(30_000);
    session.arm();
    vi.advanceTimersByTime(30_000);
    expect(endPhoneLingerWatch(true)).toBe(false);
    expect(session.close).toHaveBeenCalledTimes(3);
  });
});

describe('summarizeAfterLeave', () => {
  it('reports what each heap kept from before the work to after leaving', () => {
    expect(summarizeAfterLeave({
      before: sample(100, 0, 0),
      held: sample(180.04, 60, 1),
      after: sample(98.66, 12.25, 1),
    })).toEqual({
      pageBeforeMiB: 100,
      pageHeldMiB: 180,
      pageAfterMiB: 98.7,
      pageRetainedMiB: -1.3,
      workerBeforeMiB: 0,
      workerHeldMiB: 60,
      workerAfterMiB: 12.3,
      workerRetainedMiB: 12.3,
      workersBefore: 0,
      workersHeld: 1,
      workersAfter: 1,
    });
  });
});

describe('afterLeaveScenarios', () => {
  it('runs every scenario by default and a list in run order', () => {
    expect(afterLeaveScenarios(undefined)).toEqual(AFTER_LEAVE_SCENARIOS);
    expect(afterLeaveScenarios('guide, phone')).toEqual(['phone', 'guide']);
  });

  it('refuses an unknown scenario', () => {
    expect(() => afterLeaveScenarios('search,player')).toThrow('Unknown after-leave scenario player');
  });
});

describe('servicePortOrder', () => {
  it('tries the port the service reports first, then the usual ones once each', () => {
    expect(servicePortOrder(40123, [16888, 13579])).toEqual([40123, 16888, 13579]);
    expect(servicePortOrder(13579, [16888, 13579])).toEqual([13579, 16888]);
    expect(servicePortOrder(null, [16888])).toEqual([16888]);
  });
});

describe('runAfterLeaveBenchmark', () => {
  type Step = Parameters<typeof afterLeaveStep>[0];
  const fakeIo = (workersAlive: (scenario: AfterLeaveScenario) => boolean, advanced = false) => {
    const calls: string[] = [];
    const steps: Step[] = [];
    let workers = 0;
    let page = 100;
    const io: AfterLeaveIo & { calls: string[]; steps: Step[] } = {
      calls,
      steps,
      installParser: async () => { calls.push('parser'); },
      evaluate: (async (fn: (...args: never[]) => unknown, arg?: Step) => {
        if (fn === readServicePort) return 40123;
        if (fn !== afterLeaveStep) {
          calls.push(fn.name);
          if (fn === endPhoneLingerWatch) return advanced;
          return undefined;
        }
        if (!arg) throw new Error('Missing step');
        const step = arg;
        steps.push(step);
        calls.push(`${step.scenario}:${step.step}`);
        if (step.step === 'work') {
          workers = 1;
          page += 50;
          return { found: 1 };
        }
        if (step.step === 'leave') {
          workers = workersAlive(step.scenario) ? 1 : 0;
          page -= 49;
        }
        return undefined;
      }) as AfterLeaveIo['evaluate'],
      delay: async (milliseconds) => { vi.setSystemTime(Date.now() + milliseconds); },
      addPreloadScript: async (source) => {
        calls.push(`preload:${source.includes('benchmark-phone-probe')}`);
        return async () => { calls.push('preload:removed'); };
      },
      reload: async () => { calls.push('reload'); },
      collectGarbage: async () => undefined,
      pageHeapBytes: async () => page * MIB,
      workers: {
        count: () => workers,
        sampleHeap: async () => workers * 10 * MIB,
      },
    };
    return io;
  };

  it('runs the phone search first and makes Search load its catalog on the page', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const io = fakeIo(() => false);
    const report = await runAfterLeaveBenchmark(
      { accountId: 'a1', epgUrl: 'http://host/epg', scenarios: ['phone', 'search'] },
      io,
    );
    expect(io.calls.filter(call => !call.startsWith('waitFor'))).toEqual([
      'preload:true',
      setPhoneRemoteProbe.name,
      'reload',
      'phone:ready',
      watchPhoneLinger.name,
      'phone:work',
      'phone:leave',
      endPhoneLingerWatch.name,
      staleSearchCatalogRecords.name,
      'search:ready',
      'search:work',
      'search:leave',
      setPhoneRemoteProbe.name,
      'preload:removed',
    ]);
    expect(report.search).toMatchObject({ pageRetainedMiB: 1, workerRetainedMiB: 0, workersAfter: 0, found: 1 });
  });

  it('loads playlist helpers only for fixture setup, before the measured guide reload', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const io = fakeIo(() => false);
    await runAfterLeaveBenchmark({ accountId: 'a1', epgUrl: 'http://host/epg', scenarios: ['guide'] }, io);
    expect(io.calls.filter(call => !call.startsWith('waitFor')).slice(0, 5)).toEqual([
      'reload', 'parser', installAfterLeaveGuideFixture.name, 'reload', 'guide:ready',
    ]);
  });

  it('leaves the phone to a real service without a stand-in', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const io = fakeIo(() => false);
    await runAfterLeaveBenchmark({
      accountId: 'a1',
      epgUrl: 'http://host/epg',
      scenarios: ['phone'],
      phoneProbe: false,
      servicePorts: [1, 2],
    }, io);
    expect(io.calls.filter(call => call.startsWith('preload') || call === setPhoneRemoteProbe.name)).toEqual([]);
    expect(io.steps.find(arg => arg.step === 'work')).toMatchObject({ scenario: 'phone', servicePorts: [40123, 1, 2] });
  });

  it('waits out the phone session before sampling, and counts a Worker that never exits', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const io = fakeIo(scenario => scenario === 'phone');
    const started = Date.now();
    const report = await runAfterLeaveBenchmark(
      { accountId: 'a1', epgUrl: 'http://host/epg', scenarios: ['phone'] },
      io,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(50_000);
    expect(report.phone).toMatchObject({ workersAfter: 1, workerRetainedMiB: 10 });
  });

  it.each([true, false])('skips only the proven linger, preserving Worker waits (retained=%s)', async alive => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const io = fakeIo(() => alive, true);
    const report = await runAfterLeaveBenchmark(
      { accountId: 'a1', epgUrl: 'http://host/epg', scenarios: ['phone'] },
      io,
    );
    expect(report.durationMs).toBe(alive ? 20_000 : 2_000);
    expect(report.phone).toMatchObject({ workersHeld: 1, workersAfter: alive ? 1 : 0 });
  });
});
