import { execFile } from 'node:child_process';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { arm, collectParts, cpuCounters, deviceTools, runTv, selectProcesses } from './render-tv-suite.mjs';
import { importTv, TV_KEYS_PER_ROUND } from './render-tv.mjs';

const pair = ['--install-pair', 'a.ipk', 'b.ipk'];
function mock() {
  const steps = [];
  const tools = {
    install: vi.fn(async path => { steps.push(basename(path)); }),
    round: vi.fn(async pkg => {
      steps.push(pkg ? 'measure' : 'preflight');
      const scenes = {};
      for (const [name, keys] of Object.entries(TV_KEYS_PER_ROUND)) {
        const parts = (name === 'groups' ? [11, 11, 8] : [keys]).map(n => ({
          n, byRole: { renderer: 2 * n, gpu: n }, frames: null, intervals: Array(n - 1).fill(150),
        }));
        scenes[name] = { parts, metrics: { rendererMsPerKey: 2, gpuMsPerKey: 1, rendererDrawFramesPerKey: null } };
      }
      return { appJsSha256: pkg?.appJsSha256 ?? '0'.repeat(64), version: '1.0.0', fingerprint: 'f'.repeat(64), scenes };
    }),
  };
  const io = { bundle: vi.fn(path => ({ ipkSha256: 'c'.repeat(64), appJsSha256: basename(path)[0].repeat(64) })),
    deviceTools: vi.fn(async () => tools), save: vi.fn() };
  return { io, tools, steps };
}

describe('offline TV runner orchestration', () => {
  it.each([
    [['--render', '--dry-run'], 'Explicit TV_DEVICE required'],
    [['--render', '--cleanup'], 'Cannot combine --render'],
    [['--install-pair', 'a.ipk', 'b.ipk'], 'Expected no arguments'],
    [[], 'BENCHMARK_CATALOG_ONLY is desktop-only', { BENCHMARK_CATALOG_ONLY: '1' }],
    [['--cleanup'], 'TV device configuration failed', { BENCHMARK_CATALOG_ONLY: '1' }],
  ])('routes %j through the TV entry point without touching a device', async (args, message, env) => {
    const runner = join(import.meta.dirname, 'tv-runner.mjs');
    await expect(promisify(execFile)(process.execPath, [runner, ...args], { env: { PATH: '', ...env } }))
      .rejects.toMatchObject({ stderr: expect.stringContaining(message) });
  });

  it('cold-starts only the named app and checks the configured endpoint again before install', async () => {
    let active = true;
    const app = 'com.lennylxx.iptv';
    const profile = { name: 'dev', deviceinfo: { ip: '192.0.2.1', port: 99 } };
    const launch = [];
    const execute = vi.fn(async (exe, args, { env }) => {
      expect(env.TV_DEVICE).toBe('dev');
      if (exe === 'ares-setup-device') return { stdout: JSON.stringify([profile]) };
      expect(exe).toBe('ares-launch');
      expect(args.slice(0, 2)).toEqual(['-d', 'dev']);
      launch.push(args.slice(2));
      if (args.includes('--close')) active = false;
      return { stdout: args.includes('--running') && active ? app : '' };
    });
    const close = vi.fn(), connect = vi.fn(async () => ({ client: {}, close })), collect = vi.fn();
    const tools = await deviceTools('dev', { execute, connect, collect });
    await tools.round({ appJsSha256: 'a'.repeat(64) });
    expect(launch).toEqual([['--running'], ['--close', app], ['--running'], [app]]);
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ device: 'dev', host: '192.0.2.1', target: app }));
    expect(close).toHaveBeenCalledOnce();
    profile.deviceinfo.ip = '192.0.2.2';
    await expect(tools.install('a.ipk')).rejects.toThrow('Configured TV changed');
    profile.name = 'other';
    await expect(deviceTools('dev', { execute })).rejects.toThrow('not configured');
  });

  it.each([[[], 'dev'], [pair.slice(1), 'dev'], [['--dry-run'], undefined], [pair, '--help'],
    [['--install-pair', 'a.ipk', 'b.txt'], 'dev']])('rejects implicit modes or devices before I/O', async (args, device) => {
    const { io } = mock();
    await expect(runTv(args, device, io)).rejects.toThrow();
    expect(io.bundle).not.toHaveBeenCalled();
    expect(io.deviceTools).not.toHaveBeenCalled();
  });

  it('does not install or overwrite comparison data during dry run', async () => {
    const { io, tools } = mock();
    await runTv(['--dry-run'], 'dev', io);
    expect(io.deviceTools).toHaveBeenCalledWith('dev');
    expect(tools.install).not.toHaveBeenCalled();
    expect(io.save).toHaveBeenCalledWith('tv-render-dry-run.json', expect.objectContaining({ status: 'complete' }));
  });

  it('preflights the same device, alternates verified builds and produces importable split bursts', async () => {
    const { steps, io } = mock();
    await runTv(pair, 'dev', io);
    expect(io.deviceTools.mock.calls).toEqual([['dev']]);
    expect(steps).toEqual(['preflight', ...Array(3).fill(['a.ipk', 'measure', 'b.ipk', 'measure']).flat()]);
    const [[name, report]] = io.save.mock.calls;
    expect(name).toBe('tv-render-raw.json');
    expect(importTv(report, 'base').profile.fingerprint).toBe('f'.repeat(64));
    expect(importTv(report, 'base').scenes.groups.totalCpuMsPerKey).toBeNull();
    expect(importTv(report, 'opt').scenes.live.drawFramesPerKey).toBeNull();
  });

  it('aborts before installing on failed dry run or identical code', async () => {
    const { io, tools } = mock();
    tools.round.mockRejectedValueOnce(Error('No focus'));
    await expect(runTv(pair, 'dev', io)).rejects.toThrow('No focus');
    await expect(runTv(['--install-pair', 'a.ipk', 'a.ipk'], 'dev', io)).rejects.toThrow('Indistinguishable');
    expect(tools.install).not.toHaveBeenCalled();
    expect(io.save).not.toHaveBeenCalled();
  });

  it('refuses to continue after stale app.js is detected', async () => {
    const { io, tools } = mock();
    tools.round.mockResolvedValueOnce({ fingerprint: 'f'.repeat(64) }).mockResolvedValueOnce({ appJsSha256: '0'.repeat(64) });
    await expect(runTv(pair, 'dev', io)).rejects.toThrow('Wrong executing app.js');
    expect(tools.install).toHaveBeenCalledTimes(1);
    expect(io.save).not.toHaveBeenCalled();
  });

  it('does not install the next candidate when the measured workload differs from dry run', async () => {
    const { io, tools } = mock();
    tools.round.mockResolvedValueOnce({ fingerprint: 'f'.repeat(64) })
      .mockResolvedValueOnce({ appJsSha256: 'a'.repeat(64), fingerprint: 'e'.repeat(64) });
    await expect(runTv(pair, 'dev', io)).rejects.toThrow('fingerprint changed');
    expect(tools.install).toHaveBeenCalledTimes(1);
    expect(io.save).not.toHaveBeenCalled();
  });

  it.each([true, false])('after failed preflight restores prior running state (%s)', async wasRunning => {
    let active = wasRunning;
    const app = 'com.lennylxx.iptv';
    const execute = async (exe, args) => {
      if (exe === 'ares-setup-device') return { stdout: '[{"name":"dev","deviceinfo":{"ip":"192.0.2.1"}}]' };
      if (args.at(-1) === '--running') return { stdout: active ? app : '' };
      active = !args.includes('--close');
      return { stdout: '' };
    };
    const tools = await deviceTools('dev', { execute, connect: async () => ({ client: {}, close() {} }),
      collect: async () => { throw Error('failed'); } });
    await expect(tools.round()).rejects.toThrow('failed');
    expect(active).toBe(wasRunning);
  });

  it('does not count GPU processes from another browser or app', () => {
    const proc = (pid, parent, ...cmd) => ({ pid, parent, cmd });
    const entries = [
      proc('1', '0', 'WebAppMgr'), proc('2', '1', 'helper', '--type=zygote'),
      proc('3', '2', 'helper', '--type=renderer', '--app-id=target'),
      proc('4', '1', 'helper', '--type=gpu-process'),
      proc('5', '0', 'other'), proc('6', '5', 'helper', '--type=gpu-process'),
      proc('7', '1', 'helper', '--type=gpu-process', '--app-id=other'),
    ];
    expect(selectProcesses('target', entries)).toEqual([['3', 'renderer'], ['4', 'gpu']]);
    expect(selectProcesses('target', entries.slice(1))).toEqual([['3', 'renderer']]);
  });

  it('fingerprints animation, private row content and actual key order without returning their text', async () => {
    async function path(animation, name, moves) {
      let pos = 0, listener;
      const el = { classList: { contains: () => false }, hasAttribute: () => false,
        getAttribute: k => k === 'data-list-position' ? String(pos) : null,
        querySelector: () => ({ textContent: name }), textContent: name };
      vi.stubGlobal('document', { querySelector: () => el, documentElement: { dataset: { animation } } });
      vi.stubGlobal('window', { addEventListener: (_, fn) => { listener = fn; }, removeEventListener() {} });
      try {
        arm('selector', 3);
        for (pos of moves) listener({ keyCode: 40, isTrusted: true });
        pos = 4;
        const hit = await window.__iptvPerfFinish();
        expect(JSON.stringify(hit)).not.toContain('private');
        expect(hit.pathDigest).toMatch(/^[a-f0-9]{64}$/);
        return hit.pathDigest;
      } finally { vi.unstubAllGlobals(); }
    }
    const normal = await path('full', 'private', [0, 1, 2]);
    expect(await path('full', 'private', [0, 1, 2])).toBe(normal);
    expect(await path('reduced', 'private', [0, 1, 2])).not.toBe(normal);
    expect(await path('full', 'private2', [0, 1, 2])).not.toBe(normal);
    expect(await path('full', 'private', [2, 1, 0])).not.toBe(normal);
  });
});

it('splits small groups after re-reading the available room and excludes rewind keys', async () => {
  let room = 3;
  const rewind = vi.fn(() => { room = 4; });
  const parts = await collectParts(10, () => room, rewind, n => { room -= n; return n; });
  expect(parts).toEqual([3, 4, 3]);
  expect(rewind).toHaveBeenCalledTimes(2);
  await expect(collectParts(30, () => 0, () => {}, () => {})).rejects.toThrow('Not enough');
});

it('brackets the actual burst, sums GPU threads and rejects a restarted PID or sampling gap', () => {
  const head = { procs: [['1', 'renderer'], ['2', 'gpu'], ['3', 'gpu']], hz: 100 };
  const rows = [100, 150, 200, 250].map((t, i) => [t, [[i * 3, 'a'], [i, 'b'], [i * 2, 'c']]]);
  const hit = { times: [151], end: 198 };
  expect(cpuCounters(rows, head, hit).renderer).toBeCloseTo(28.2);
  expect(cpuCounters(rows, head, hit).gpu).toBeCloseTo(28.2);
  rows[2][1][0][1] = 'd';
  expect(() => cpuCounters(rows, head, hit)).toThrow('Process changed');
  rows[2][0] = 280;
  expect(() => cpuCounters(rows, head, hit)).toThrow('Gap');
});
