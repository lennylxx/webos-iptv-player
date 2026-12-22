import { afterEach, expect, it, vi } from 'vitest';
import { runDesktop } from './render-desktop.ts';
import { collectTvScene, type CpuRow } from './render-tv.ts';
import type { TraceEvent } from '../driver/trace.ts';
import type { RenderScene } from '../fixtures/render.ts';

const { launch, driver } = vi.hoisted(() => ({
  launch: vi.fn<() => Promise<unknown>>(),
  driver: {
    open: vi.fn<() => Promise<RenderScene>>(async () => ({ scene: 'live', selector: '.row', keys: ['ArrowDown'] })),
    arm: vi.fn(async () => {}),
    finish: vi.fn(async () => ({ times: [100], end: 150, dispatches: [0], path: 'a'.repeat(64) })),
    probe: vi.fn(async () => {}),
  },
}));

vi.mock('@playwright/test', () => ({ chromium: { launch } }));
vi.mock('./desktop-host.ts', async original => ({
  ...await original<object>(), monitorHost: async () => () => undefined,
}));
vi.mock('../driver/trace-render.ts', () => ({ renderDriver: () => driver, renderFixtureHash: () => 'fixture' }));
vi.mock('node:fs/promises', async original => ({
  ...await original<object>(), readFile: async () => 'bundle', readdir: async () => [],
}));
vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));
vi.mock('node:os', async original => {
  let idle = 0;
  return { ...await original<object>(), cpus: () => [{ times: { idle: ++idle } }] };
});

const events: TraceEvent[] = [
  { name: 'render-idle-start', ts: 1 }, { name: 'render-idle-end', ts: 2 },
  { name: 'EventDispatch', ts: 3, ph: 'X', args: { data: { type: 'keydown' } } },
  { name: 'DrawFrame', ts: 4 }, { name: 'render-end', ts: 5 },
].map(e => ({ pid: 1, tid: 2, ph: 'I', cat: 'blink.user_timing', ...e }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  driver.finish.mockReset();
  vi.clearAllMocks();
});

function mockBrowser(traceEvents: TraceEvent[]) {
  const calls: string[] = [];
  launch.mockImplementation(async () => {
    let cpuTime = 0;
    const cdp = {
      once: (_name: string, done: (info: object) => void) => done({ stream: 'stream' }),
      async send(method: string) {
        calls.push(method);
        if (method === 'SystemInfo.getProcessInfo') return { processInfo: [{ id: 1, type: 'renderer', cpuTime: ++cpuTime }] };
        if (method === 'IO.read') return { data: JSON.stringify({ traceEvents }), eof: true };
        return {};
      },
    };
    return {
      newPage: async () => ({
        setDefaultTimeout() {}, context: () => ({ route() {}, newCDPSession: () => cdp }),
        emulateMedia() {}, addInitScript() {}, goto() {}, keyboard: { press() { calls.push('key'); } },
      }),
      newBrowserCDPSession: () => cdp, version: () => '1', close() {},
    };
  });
  return calls;
}

it('measures desktop CPU before tracing a fresh browser', async () => {
  vi.stubEnv('RENDER_KEYS', '1');
  vi.stubEnv('RENDER_ROUNDS', '1');
  vi.stubEnv('RENDER_SCENES', 'live');
  const calls = mockBrowser(events);
  const save = vi.fn<Parameters<typeof runDesktop>[1]>();
  const [report] = await runDesktop(['dist'], save);
  expect(report.scenes.live).toMatchObject({ rendererCpuMsPerKey: 1000, drawFramesPerKey: 1 });
  expect(launch).toHaveBeenCalledTimes(3);
  const cpu = ['SystemInfo.getProcessInfo', 'key', 'SystemInfo.getProcessInfo'];
  expect(calls.slice(0, -2)).toEqual([...cpu, 'Tracing.start', 'key', 'Tracing.end']);
});

it.each([1, 2])('shortens stable 60-key desktop scenes only for a single build (%i)', async builds => {
  vi.stubEnv('RENDER_SCENES', 'live');
  vi.stubEnv('RENDER_ROUNDS', undefined);
  vi.stubEnv('RENDER_KEYS', undefined);
  const dispatches = Array.from({ length: 60 }, (_, i) => i * 150);
  driver.finish.mockResolvedValue({ times: [], end: 9000, dispatches, path: 'a'.repeat(64) });
  const calls = mockBrowser([
    ...events.slice(0, 2), ...dispatches.map(ms => ({ ...events[2], ts: ms * 1000 + 3 })),
    { ...events[3], ts: 9000000 }, { ...events[4], ts: 9000001 },
  ]);
  let tick = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => tick++ * 75);
  const reports = await runDesktop(['first', 'second'].slice(0, builds), async () => {});
  const count = builds === 1 ? 3 : 5;
  expect(reports.map(r => r.sceneRounds.live)).toEqual(Array(builds).fill(count));
  expect(calls.filter(c => c === 'key')).toHaveLength(count * builds * 2 * 60);
});

function tvTools() {
  const rows: CpuRow[] = [[100, [[1, 'a']]], [150, [[4, 'a']]]];
  const verify = vi.fn<() => void>();
  const stop = vi.fn(async () => events);
  const tools: Parameters<typeof collectTvScene>[2] = {
    driver, open: driver.open, press: vi.fn(async () => {}), verifyDevice() {},
    holdOverlay: vi.fn(async () => {}),
    startCpu: () => ({ rows, head: { hz: 100, procs: [['1', 'renderer']], deviceDigest: 'd'.repeat(64) },
      done: Promise.resolve(), ready: async () => {}, verify }),
    startTrace: async () => stop,
  };
  return { tools, verify, stop };
}

it('finishes TV CPU sampling before tracing a fresh scene', async () => {
  const { tools, verify, stop } = tvTools();
  const result = await collectTvScene('live', 1, tools);
  expect(result).toMatchObject({ rendererMs: 30, traceDispatches: [0], trace: { drawFramesPerKey: 1 } });
  expect(driver.open).toHaveBeenCalledTimes(2);
  expect(tools.press).toHaveBeenCalledTimes(2);
  expect(verify.mock.invocationCallOrder[0]).toBeLessThan(driver.open.mock.invocationCallOrder[1]);
  expect(stop).toHaveBeenCalledOnce();
  expect(verify).toHaveBeenCalledOnce();
});

it.each(['sidebar', 'menu', 'aspect'])('keeps %s open after setup keys and before both idle windows', async name => {
  const { tools } = tvTools();
  const steps: string[] = [];
  tools.holdOverlay = async selector => { steps.push(selector); };
  tools.driver = { ...driver, arm: async () => { steps.push('arm'); } };
  await collectTvScene(name, 1, tools);
  const title = name === 'sidebar' ? '.player-sidebar.visible .sidebar-channel-title' : '#player-menu.visible .menu-header';
  expect(steps).toEqual([title, 'arm', title, 'arm']);
});

it.each(['cpu', 'trace'])('retries only a mistimed TV %s pass with fresh input', async pass => {
  const { tools, verify, stop } = tvTools();
  const valid = { times: [100], end: 150, dispatches: [0], path: 'a'.repeat(64) };
  if (pass === 'trace') driver.finish.mockResolvedValueOnce(valid);
  driver.finish.mockResolvedValueOnce({ ...valid, dispatches: [0, 195] });
  const result = await collectTvScene('live', 1, tools);
  expect(result.dispatches).toEqual([0]);
  expect(driver.open).toHaveBeenCalledTimes(3);
  expect(verify).toHaveBeenCalledTimes(pass === 'cpu' ? 2 : 1);
  expect(stop).toHaveBeenCalledTimes(pass === 'trace' ? 2 : 1);
});

it('rejects persistent TV cadence errors rather than accepting a noisy sample', async () => {
  const { tools, verify } = tvTools();
  driver.finish.mockResolvedValue({ times: [100], end: 150, dispatches: [0, 195], path: 'a'.repeat(64) });
  await expect(collectTvScene('live', 1, tools)).rejects.toThrow(/cadence/);
  expect(verify).toHaveBeenCalledTimes(3);
});

it('stops after a failed TV CPU pass and keeps CPU results when tracing is unavailable', async () => {
  const { tools, verify, stop } = tvTools();
  driver.finish.mockRejectedValueOnce(Error('focus'));
  await expect(collectTvScene('live', 1, tools)).rejects.toThrow('focus');
  expect(stop).not.toHaveBeenCalled();
  expect(verify).toHaveBeenCalledOnce();
  tools.startTrace = async () => null;
  expect((await collectTvScene('live', 1, tools)).traceDispatches).toBeNull();
});
