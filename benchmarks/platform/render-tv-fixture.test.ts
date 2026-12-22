import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { withRenderFixture } from './tv-environment.ts';
import type { TvClient } from './tv-runner.ts';

vi.mock('node:fs/promises', async original => ({
  ...await original<typeof import('node:fs/promises')>(),
  readFile: async (file: string) => file.endsWith('package.json') ? '{"version":"1.0.0"}' : Buffer.from('bundle'),
}));

vi.mock('../driver/app-teardown.ts', async original => ({
  ...await original<typeof import('../driver/app-teardown.ts')>(),
  checkDebuggerSupport: async () => 100,
  navigateWithoutCache: async () => {},
  withAppStopped: async (_client: unknown, _evaluate: unknown, work: () => Promise<unknown>,
    options: { reload: (url: string) => Promise<void> }) => {
    const result = await work();
    await options.reload('file:///index.html');
    return result;
  },
}));

afterEach(() => vi.restoreAllMocks());

function fixture(pending = false, restored = true) {
  const events: string[] = [];
  const bundleSha256 = createHash('sha256').update('bundle').digest('hex');
  const client = {
    async call(method: string, params: { expression?: string }) {
      if (method !== 'Runtime.evaluate') return { identifier: '1' };
      const expression = params.expression!;
      let value: unknown = true;
      if (expression.includes('readInstalledBuild')) value = { version: '1.0.0', bundleSha256 };
      else if (expression.includes('hasBenchmarkBackup')) value = pending;
      else if (expression.includes('installBenchmarkFixture')) {
        expect(expression).toContain('"profilePlaylist":{"id":"benchmark-render","name":"Render","url":"http://host/list.m3u"}');
        expect(expression).toContain(`"keepBackup":${pending}`);
        events.push(pending ? 'reset' : 'backup');
        pending = true;
      } else if (expression.includes('cleanupBenchmarkFixture')) {
        events.push('restore');
        pending = !restored;
        value = { restored };
      }
      return { result: { value } };
    },
    on: () => () => {},
  } as TvClient;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  return { events, run: (fail = false) => withRenderFixture(client, 'http://host', '', async launch => {
    for (let i = 0; i < 3; i++) {
      await launch();
      events.push('measure');
      if (fail) throw Error('sample failed');
    }
    return 'complete';
  }) };
}

it('keeps one original backup across three fresh render accounts and restores it before returning', async () => {
  const { events, run } = fixture();
  await expect(run()).resolves.toBe('complete');
  expect(events).toEqual(['backup', 'measure', 'reset', 'measure', 'reset', 'measure', 'restore']);
});

it('restores after a failed measurement and refuses to publish when restoration is unconfirmed', async () => {
  const { events, run } = fixture();
  await expect(run(true)).rejects.toThrow('sample failed');
  expect(events).toEqual(['backup', 'measure', 'restore']);
  await expect(fixture(false, false).run()).rejects.toThrow('cleanup failed');
});

it('does not consume an interrupted benchmark backup', async () => {
  const { events, run } = fixture(true);
  await expect(run()).rejects.toThrow(/Pending/);
  expect(events).toEqual([]);
});
