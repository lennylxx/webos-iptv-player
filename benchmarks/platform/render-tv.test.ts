import { execFile } from 'node:child_process';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { cpuCounters, deviceTools, focusRenderChannel, guardRenderStorage, runInstalledTv, runTv,
  selectProcesses, type CpuHeader, type CpuRow } from './render-tv.ts';
import { importTv, type TvRound, type TvScene } from '../report/render-tv.ts';
import { defaults, renderAssets, renderPlan, scenes as names, timing } from '../fixtures/render.ts';
import { unavailableTrace } from '../driver/trace.ts';

const pair = ['--install-pair', 'a.ipk', 'b.ipk'];
const preflight: TvRound = { appJsSha256: '0'.repeat(64), version: '1.0.0', scenes: {}, fingerprint: 'f'.repeat(64) };
function mockClient() {
  return { call: async () => { throw Error('Unexpected CDP call'); }, on: () => () => {} };
}

function mock() {
  const steps: string[] = [];
  const tools = {
    install: vi.fn(async (path: string) => { steps.push(basename(path)); }),
    round: vi.fn(async (pkg?: Pick<TvRound, 'appJsSha256'>): Promise<TvRound> => {
      steps.push(pkg ? 'measure' : 'preflight');
      const scenes: Record<string, TvScene> = {};
      for (const name of names) {
        scenes[name] = { path: 'c'.repeat(64), rendererMs: 2 * defaults.keys, trace: unavailableTrace,
          dispatches: Array.from({ length: defaults.keys }, (_, i) => i * timing.intervalMs), traceDispatches: null };
      }
      return { appJsSha256: pkg?.appJsSha256 ?? '0'.repeat(64), version: '1.0.0', fingerprint: 'f'.repeat(64), scenes };
    }),
  };
  const io = { bundle: vi.fn((path: string) => ({ ipkSha256: 'c'.repeat(64), appJsSha256: basename(path)[0].repeat(64) })),
    deviceTools: vi.fn(async () => tools), save: vi.fn<(name: string, report: unknown) => Promise<void>>() };
  const isolate = vi.fn<NonNullable<Parameters<typeof runInstalledTv>[1]>>(async (_device, collect) => {
    steps.push('backup');
    try { return await collect(() => tools.round()); }
    finally { steps.push('restore'); }
  });
  return { io, tools, steps, isolate };
}

describe('offline TV runner orchestration', () => {
  it('confirms Live focus when the first Right leaves focus on the group rail', async () => {
    const press = vi.fn<Parameters<typeof focusRenderChannel>[1]>(async () => {});
    const states = ['pending', 'group', 'group', 'channel'] as const;
    let index = 0;
    await focusRenderChannel(async () => states[index++], press);
    expect(press.mock.calls).toEqual([['ArrowRight'], ['ArrowRight']]);
    await focusRenderChannel(async () => 'channel', press);
    expect(press).toHaveBeenCalledTimes(2);
  });

  it('measures the same installed build in the shared rounds without an install or preflight', async () => {
    const { isolate, tools, steps } = mock();
    const report = await runInstalledTv('dev', isolate);
    expect(isolate).toHaveBeenCalledWith('dev', expect.any(Function), renderPlan());
    expect(steps).toEqual(['backup', ...Array(3).fill('preflight'), 'restore']);
    expect(tools.round).toHaveBeenCalledTimes(3);
    expect(report.sceneRounds).toEqual(Object.fromEntries(names.map(name => [name, 3])));
    expect(tools.install).not.toHaveBeenCalled();
    expect(report.build).toEqual({ appJsSha256: preflight.appJsSha256, version: preflight.version });
    expect(report.profile).toMatchObject({ ...defaults, fingerprint: preflight.fingerprint });
    expect(report.unsupported).toContain('scenes.menu.drawFramesPerKey');
    expect(report.scenes.groups.rendererCpuMsPerKey).toBe(2);
  });

  it('keeps measuring only unresolved TV scenes without losing the original paths', async () => {
    const { tools } = mock();
    const measured: string[][] = [];
    const report = await runInstalledTv('dev', async (_device, collect) => collect(async stopped => {
      const round = await tools.round();
      const i = measured.length;
      round.scenes.live.rendererMs = [1, 2, 9, 2.2, 5][i] * defaults.keys;
      round.scenes.groups.rendererMs = [1, 2, 9, 8, 5][i] * defaults.keys;
      for (const [name, { path }] of stopped) {
        expect(path).toBe(round.scenes[name].path);
        delete round.scenes[name];
      }
      measured.push(Object.keys(round.scenes));
      return round;
    }));
    expect(measured).toEqual([names, names, names, ['live', 'groups'], ['groups']]);
    expect(report.sceneRounds).toMatchObject({ live: 4, groups: 5, settings: 3 });
    expect(report.scenes.live.rendererCpuMsPerKey).toBe(2.1);
    expect(report.scenes.groups.rendererCpuMsPerKey).toBe(5);
    expect(Object.keys(report.paths)).toEqual(names);
  });

  it('honors an explicit five-round TV run even with identical samples', async () => {
    vi.stubEnv('RENDER_ROUNDS', '5');
    try {
      const { isolate, tools } = mock();
      await runInstalledTv('dev', isolate);
      expect(tools.round).toHaveBeenCalledTimes(5);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    { appJsSha256: 'b'.repeat(64) }, { version: '2.0.0' }, { fingerprint: 'c'.repeat(64) },
  ])('stops installed measurements on identity drift: %j', async change => {
    const { isolate, tools, steps } = mock();
    tools.round.mockResolvedValueOnce(preflight).mockResolvedValueOnce({ ...preflight, ...change });
    await expect(runInstalledTv('dev', isolate)).rejects.toThrow(/changed/);
    expect(steps).toEqual(['backup', 'restore']);
    expect(tools.round).toHaveBeenCalledTimes(2);
    expect(tools.install).not.toHaveBeenCalled();
  });

  it('rejects an incomplete scene in any installed round', async () => {
    const { isolate, tools } = mock();
    const incomplete = await tools.round();
    incomplete.scenes.groups.dispatches.pop();
    tools.round.mockResolvedValueOnce(incomplete);
    await expect(runInstalledTv('dev', isolate)).rejects.toThrow(/key hits/);
  });

  it('does not publish an installed measurement if restoration fails after all rounds', async () => {
    const { tools } = mock();
    await expect(runInstalledTv('dev', async (_device, collect) => {
      await collect(() => tools.round());
      throw Error('private transport error');
    })).rejects.toThrow(/no report written/);
    expect(tools.round).toHaveBeenCalledTimes(3);
  });

  it('serves enough synthetic rows and silent PCM for the full sidebar burst', () => {
    const { playlist, xml, audio } = renderAssets('http://host');
    const urls = playlist.split('\n').filter(line => !line.startsWith('#'));
    expect(urls.length).toBeGreaterThan(defaults.keys);
    expect(urls.every((url, i) => url === `http://host/${i + 1}.wav`)).toBe(true);
    expect(xml).toContain('<title>Show 1-4</title>');
    expect(audio.toString('ascii', 8, 12)).toBe('WAVE');
    expect(audio.readUInt32LE(40)).toBe(audio.length - 44);
    expect(audio.readUInt32LE(40) / audio.readUInt32LE(28)).toBeGreaterThan(120);
  });

  it('blocks unrelated persistent writes and outside media before playback', () => {
    class Database {
      transaction(_stores: string | string[], _mode: string) { return true; }
    }
    class Media {
      value = '';
      set src(value: string) { this.value = value; }
    }
    vi.stubGlobal('IDBDatabase', Database);
    vi.stubGlobal('HTMLMediaElement', Media);
    vi.stubGlobal('HTMLSourceElement', class { set src(_value: string) {} });
    vi.stubGlobal('window', {});
    try {
      guardRenderStorage('http://host');
      const db = new Database();
      expect(() => db.transaction(['channel-state', 'favorites'], 'readwrite')).toThrow(/persistent/);
      expect(() => db.transaction('user-meta', 'readwrite')).toThrow(/persistent/);
      expect(db.transaction('recently-watched', 'readwrite')).toBe(true);
      const media = new Media();
      expect(() => { media.src = 'http://host/other'; }).toThrow(/media/);
      media.src = 'http://host/1.wav';
      expect(media.value).toBe('http://host/1.wav');
    } finally { vi.unstubAllGlobals(); }
  });

  it.each<[string[], string, NodeJS.ProcessEnv?]>([
    [['--render', '--dry-run'], 'Explicit TV_DEVICE required'],
    [['--render', '--cleanup'], 'Cannot combine --render'],
    [['--install-pair', 'a.ipk', 'b.ipk'], 'Expected no arguments'],
    [[], 'TV device configuration failed', { BENCHMARK_SUITE: 'catalog' }],
    [['--cleanup'], 'TV device configuration failed', { BENCHMARK_SUITE: 'catalog' }],
  ])('routes %j through the TV entry point without touching a device', async (args, message, env) => {
    const runner = join(import.meta.dirname, '../cli/tv.ts');
    await expect(promisify(execFile)(process.execPath, [runner, ...args], { env: { PATH: '', ...env } }))
      .rejects.toMatchObject({ stderr: expect.stringContaining(message) });
  });

  it('cold-starts only the named app and checks the configured endpoint again before install', async () => {
    let active = true;
    const app = 'com.lennylxx.iptv';
    const profile = { name: 'dev', deviceinfo: { ip: '192.0.2.1', port: 99 } };
    const launch: string[][] = [];
    const execute = vi.fn(async (exe: string, args: string[], { env }: { env: NodeJS.ProcessEnv }) => {
      expect(env.TV_DEVICE).toBe('dev');
      if (exe === 'ares-setup-device') return { stdout: JSON.stringify([profile]) };
      expect(exe).toBe('ares-launch');
      expect(args.slice(0, 2)).toEqual(['-d', 'dev']);
      launch.push(args.slice(2));
      if (args.includes('--close')) active = false;
      return { stdout: args.includes('--running') && active ? app : '' };
    });
    const close = vi.fn<() => void>(), connect = vi.fn(async () => ({ client: mockClient(), close }));
    const collect = vi.fn<() => Promise<TvRound>>();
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

  it.each<[string[], string | undefined]>([[[], 'dev'], [pair.slice(1), 'dev'], [['--dry-run'], undefined], [pair, '--help'],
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

  it('preflights the same device, alternates verified builds and produces importable measurements', async () => {
    const { steps, io } = mock();
    await runTv(pair, 'dev', io);
    expect(io.deviceTools.mock.calls).toEqual([['dev']]);
    expect(steps).toEqual(['preflight', ...Array(defaults.rounds).fill(['a.ipk', 'measure', 'b.ipk', 'measure']).flat()]);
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
    tools.round.mockResolvedValueOnce(preflight).mockResolvedValueOnce({ ...preflight, appJsSha256: '0'.repeat(64) });
    await expect(runTv(pair, 'dev', io)).rejects.toThrow('Wrong executing app.js');
    expect(tools.install).toHaveBeenCalledTimes(1);
    expect(io.save).not.toHaveBeenCalled();
  });

  it('does not install the next candidate when the measured workload differs from dry run', async () => {
    const { io, tools } = mock();
    tools.round.mockResolvedValueOnce(preflight)
      .mockResolvedValueOnce({ ...preflight, appJsSha256: 'a'.repeat(64), fingerprint: 'e'.repeat(64) });
    await expect(runTv(pair, 'dev', io)).rejects.toThrow('fingerprint changed');
    expect(tools.install).toHaveBeenCalledTimes(1);
    expect(io.save).not.toHaveBeenCalled();
  });

  it.each([true, false])('never cold-launches a real account for preflight (%s)', async wasRunning => {
    let active = wasRunning;
    const app = 'com.lennylxx.iptv';
    const execute = async (exe: string, args: string[]) => {
      if (exe === 'ares-setup-device') return { stdout: '[{"name":"dev","deviceinfo":{"ip":"192.0.2.1"}}]' };
      if (args[args.length - 1] === '--running') return { stdout: active ? app : '' };
      active = !args.includes('--close');
      return { stdout: '' };
    };
    const tools = await deviceTools('dev', { execute, connect: async () => ({ client: mockClient(), close() {} }),
      collect: async () => { throw Error('failed'); } });
    await expect(tools.round()).rejects.toThrow(wasRunning ? 'failed' : 'Open the app');
    expect(active).toBe(wasRunning);
  });

  it('does not count GPU processes from another browser or app', () => {
    const proc = (pid: string, parent: string, ...cmd: string[]) => ({ pid, parent, cmd });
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

  it('serializes the actual Node preloads and trusted key probe without module-local helpers', async () => {
    const script = `
      import { runInNewContext } from 'node:vm';
      import { preload, samplerSource } from './benchmarks/platform/render-tv.ts';
      import { armRender } from './benchmarks/driver/trace-render.ts';
      import { focusedKey, renderNow } from './benchmarks/fixtures/render.ts';
      let key, pos = 0;
      const realm = {
        Storage: class {}, IDBDatabase: class {}, HTMLMediaElement: class { set src(value) {} },
        HTMLSourceElement: class { set src(value) {} }, performance, setTimeout,
        window: { addEventListener(_, listener) { key = listener }, removeEventListener() {} },
        document: { querySelectorAll: () => [{ matches: () => true, dataset: { key: String(pos) } }] },
      };
      runInNewContext(preload('http://host'), realm);
      if (realm.window.Date.now() !== renderNow) throw Error('Clock failed');
      try { runInNewContext(samplerSource(60), { require() { throw Error('sampler entered') } }); }
      catch (error) { if (error.message !== 'sampler entered') throw error; }
      runInNewContext('(' + armRender + ')({ keys: ["ArrowDown", "ArrowUp"] }, 0, ' + focusedKey + ')', realm);
      key({ keyCode: 40, isTrusted: true }); pos++;
      key({ keyCode: 38, isTrusted: true }); pos--;
      console.log(JSON.stringify((await realm.window.__renderFinish()).path));
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script]);
    expect(JSON.parse(stdout)).toEqual(['0', '1', '0']);
  });
});

it('brackets the actual burst, sums GPU threads and rejects a restarted PID or sampling gap', () => {
  const head: CpuHeader = { procs: [['1', 'renderer'], ['2', 'gpu'], ['3', 'gpu']], hz: 100 };
  const rows = [100, 150, 200, 250].map<CpuRow>((t, i) => [t, [[i * 3, 'a'], [i, 'b'], [i * 2, 'c']]]);
  const hit = { times: [151], end: 198 };
  expect(cpuCounters(rows, head, hit).renderer).toBeCloseTo(28.2);
  expect(cpuCounters(rows, head, hit).gpu).toBeCloseTo(28.2);
  rows[2][1][0][1] = 'd';
  expect(() => cpuCounters(rows, head, hit)).toThrow('Process changed');
  rows[2][0] = 280;
  expect(() => cpuCounters(rows, head, hit)).toThrow('Gap');
});
