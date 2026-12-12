import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AFTER_LEAVE_SCENARIOS,
  afterLeaveScenarios,
  afterLeaveStep,
  readServicePort,
  runAfterLeaveBenchmark,
  servicePortOrder,
  setPhoneRemoteProbe,
  staleSearchCatalogRecords,
  summarizeAfterLeave,
} from './after-leave-suite.mjs';

const MIB = 1_048_576;
const sample = (pageMiB, workerMiB, workers) => ({
  pageBytes: pageMiB * MIB,
  workerBytes: workerMiB * MIB,
  workers,
});

afterEach(() => {
  vi.useRealTimers();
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
  const fakeIo = (workersAlive) => {
    const calls = [];
    let workers = 0;
    let page = 100;
    const io = {
      calls,
      evaluate: async (fn, arg) => {
        calls.push(fn === afterLeaveStep ? `${arg.scenario}:${arg.step}` : fn.name);
        if (fn === afterLeaveStep && arg.step === 'work') {
          workers = 1;
          page += 50;
          return { found: 1 };
        }
        if (fn === afterLeaveStep && arg.step === 'leave') {
          workers = workersAlive(arg.scenario) ? 1 : 0;
          page -= 49;
        }
        return undefined;
      },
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
      'phone:work',
      'phone:leave',
      staleSearchCatalogRecords.name,
      'search:ready',
      'search:work',
      'search:leave',
      setPhoneRemoteProbe.name,
      'preload:removed',
    ]);
    expect(report.search).toMatchObject({ pageRetainedMiB: 1, workerRetainedMiB: 0, workersAfter: 0, found: 1 });
  });

  it('leaves the phone to a real service without a stand-in', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const io = fakeIo(() => false);
    const steps = [];
    const evaluate = io.evaluate;
    io.evaluate = async (fn, arg) => {
      if (fn === afterLeaveStep) steps.push(arg);
      if (fn === readServicePort) return 40123;
      return evaluate(fn, arg);
    };
    await runAfterLeaveBenchmark({
      accountId: 'a1',
      epgUrl: 'http://host/epg',
      scenarios: ['phone'],
      phoneProbe: false,
      servicePorts: [1, 2],
    }, io);
    expect(io.calls.filter(call => call.startsWith('preload') || call === setPhoneRemoteProbe.name)).toEqual([]);
    expect(steps.find(arg => arg.step === 'work')).toMatchObject({ scenario: 'phone', servicePorts: [40123, 1, 2] });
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
});
