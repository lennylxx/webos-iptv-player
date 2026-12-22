import { afterAll, expect, it, vi } from 'vitest';
import { runTvProfiles } from './tv-profiles.ts';
import { runTvBenchmark } from './tv-environment.ts';

vi.hoisted(() => {
  for (const name of ['SUITE', 'PHASES', 'SCENE', 'CASE', 'INTERACTIVE_PROFILE_DIR']) {
    vi.stubEnv(`BENCHMARK_${name}`, undefined);
  }
});
afterAll(() => vi.unstubAllEnvs());

const { call, setup } = vi.hoisted(() => ({
  call: vi.fn(async (method: string): Promise<unknown> => {
    if (method === 'HeapProfiler.stopSampling') {
      return { profile: { head: { selfSize: 0, callFrame: { functionName: '' } } } };
    }
    return {};
  }),
  setup: vi.fn<() => Promise<void>>(),
}));

vi.mock('./tv-runner.ts', () => ({
  withTv: (_id: string, work: (client: { call: typeof call }) => Promise<void>) => work({ call }),
}));
vi.mock('../../scripts/cdp-client.mjs', () => ({
  resolveConfiguredDeviceIp: () => '127.0.0.1',
}));
vi.mock('../driver/app-teardown.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../driver/app-teardown.ts')>(),
  checkDebuggerSupport: async () => 132,
  automaticCleanup: setup,
  withAppStopped: setup,
}));

it.each(['full', 'footprint'])('rejects discarded allocations before %s setup or restore', async mode => {
  call.mockClear();
  const run = mode === 'full' ? runTvBenchmark() : runTvProfiles(runTvBenchmark, 'footprint');
  await expect(run).rejects.toThrow('Debugger cannot sample collected allocations');
  expect(call.mock.calls.map(([method]) => method)).toEqual([
    'HeapProfiler.startSampling', 'Runtime.evaluate', 'HeapProfiler.collectGarbage', 'HeapProfiler.stopSampling',
  ]);
  expect(setup).not.toHaveBeenCalled();
});

it.each([
  ['footprint', 'heap,poster', false],
  ['footprint', 'xmltv', true],
  ['core', 'poster', true],
] as const)('only skips the allocation preflight for standalone non-parser scenes: %s %s', async (suite, scene, parser) => {
  vi.stubEnv('BENCHMARK_SUITE', suite).stubEnv('BENCHMARK_SCENE', scene);
  try {
    call.mockClear().mockRejectedValueOnce(new Error('Stopped at first command'));
    await expect(runTvProfiles(runTvBenchmark, 'footprint')).rejects.toThrow('Stopped at first command');
    expect(call.mock.calls[0][0]).toBe(parser ? 'HeapProfiler.startSampling' : 'Runtime.evaluate');
  } finally {
    vi.stubEnv('BENCHMARK_SUITE', undefined).stubEnv('BENCHMARK_SCENE', undefined);
  }
});

it('leaves a previous TV backup to explicit recovery before opening a new profile', async () => {
  call.mockClear().mockResolvedValueOnce({ result: { value: true } });
  setup.mockClear();
  const profile = vi.fn<() => Promise<void>>();
  await expect(runTvBenchmark(profile)).rejects.toThrow('Pending TV benchmark backup');
  expect(profile).not.toHaveBeenCalled();
  expect(setup).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledOnce();
});

it('continues to installed-build verification when a collected allocation survives in a nested sample', async () => {
  call.mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce({})
    .mockResolvedValueOnce({ profile: { head: {
      selfSize: 0, callFrame: { functionName: '' },
      children: [{ selfSize: 1024, callFrame: { functionName: 'allocationProbe' } }],
    } } })
    .mockResolvedValueOnce({ result: { value: false } })
    .mockRejectedValueOnce(new Error('Stopped at build verification'));
  await expect(runTvBenchmark()).rejects.toThrow('Stopped at build verification');
});
