import { execFile, execFileSync, spawn, type ExecFileSyncOptionsWithBufferEncoding } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectCdpWithAresFallback } from '../../scripts/cdp-client.mjs';
import { defaults, fixRenderClock, renderAssets, renderNow, renderPlan, scenes, timing, viewport, type RenderKey } from '../fixtures/render.ts';
import { ROUTES } from '../../shared/routes.ts';
import { formatUrlHost, resolveLocalAddress } from '../shared/helpers.ts';
import { configuredDevice } from './device.ts';
import { withTv, type TvClient } from './tv-runner.ts';
import { withRenderFixture } from './tv-environment.ts';
import { isolateProfileSync } from './tv-profiles.ts';
import { bounded, boundedCall, type TeardownClient } from '../driver/app-teardown.ts';
import { importTv, stableTvScene, summarizeTv, TvReportError, type StoppedScenes,
  type TvReport, type TvRound, type TvScene } from '../report/render-tv.ts';
import { analyzeTrace, dispatchTimes, traceCategories, unavailableTrace, type TraceEvent } from '../driver/trace.ts';
import { renderDriver, renderFixtureHash } from '../driver/trace-render.ts';
import { adaptiveRender, paced, type RenderGate } from '../metrics/render.ts';

interface ProcEntry { pid: string; parent: string; cmd: string[]; gpuThreads?: string[] }
type Role = [string, 'renderer' | 'gpu'];
export type CpuRow = [number, [number, string][]];
export interface CpuHeader { procs: Role[]; hz: number }
interface Hit { times: number[]; end: number }
type Expected = Pick<TvRound, 'appJsSha256'>;
type Client = TeardownClient & {
  on(method: 'Tracing.tracingComplete', listener: (event: { dataLossOccurred?: boolean }) => void): () => void;
  on(method: 'Tracing.dataCollected', listener: (event: { value: TraceEvent[] }) => void): () => void;
  on(method: 'Debugger.scriptParsed', listener: (event: { url: string; scriptId: string }) => void): () => void;
};

declare global {
  interface Window {
    __renderFixture?: string;
  }
}

const app = 'com.lennylxx.iptv';
const tv = fileURLToPath(new URL('../../scripts/tv.sh', import.meta.url));
const out = fileURLToPath(new URL('../../test-output/benchmarks/', import.meta.url));
const run = promisify(execFile);
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export class MeasurementError extends Error {}
function check(ok: unknown, reason: string): asserts ok { if (!ok) throw new MeasurementError(reason); }

async function wait(checkReady: () => unknown, timeout = 12000) {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) if (await checkReady()) return;
  throw new MeasurementError('Timed out waiting for TV measurement');
}

function bundle(path: string) {
  const member = (name: string, entry: string) => {
    const options: ExecFileSyncOptionsWithBufferEncoding = { maxBuffer: 128 << 20, stdio: ['pipe', 'pipe', 'pipe'] };
    const input = execFileSync('tar', ['-xOf', path, name], options);
    return execFileSync('tar', ['-xzOf', '-', entry], { ...options, input });
  };
  check(member('control.tar.gz', './control').toString().split(/\r?\n/).some(s => s.trim() === `Package: ${app}`),
    'Unexpected package ID');
  return { ipkSha256: sha(readFileSync(path)), appJsSha256: sha(member('data.tar.gz', `usr/palm/applications/${app}/js/app.js`)) };
}

// Both functions run on the TV's Node 0.12. Unknown GPU ownership is unmeasured.
export function selectProcesses(appId: string, entries: ProcEntry[]) {
  function has(p: ProcEntry, arg: string) { return p.cmd.indexOf(arg) >= 0; }
  var renderers = entries.filter(function(p) { return has(p, '--type=renderer') && has(p, '--app-id=' + appId); });
  if (renderers.length !== 1) throw Error('Missing unique renderer');
  var p = renderers[0], roles: Role[] = [[p.pid, 'renderer']], byPid: Record<string, ProcEntry> = {};
  entries.forEach(function(e) { byPid[e.pid] = e; });
  for (var depth = 0; depth < 16 && (p = byPid[p.parent]); depth++) {
    if (!/^(WebAppMgr|WebAppManager|gwam)$/i.test(p.cmd[0].split('/').pop()!) ||
        p.cmd.some(function(arg) { return arg.indexOf('--type=') === 0; })) continue;
    if (has(p, '--in-process-gpu')) {
      (p.gpuThreads || []).forEach(function(tid) { roles.push([p.pid + '/task/' + tid, 'gpu']); });
    } else {
      var gpu = entries.filter(function(e) { return e.parent === p.pid && has(e, '--type=gpu-process') &&
        !e.cmd.some(function(arg) { return arg.indexOf('--app-id=') === 0 && arg !== '--app-id=' + appId; }); });
      if (gpu.length === 1) roles.push([gpu[0].pid, 'gpu']);
    }
    break;
  }
  return roles;
}

function sample(appId: string, duration: number, select: typeof selectProcesses) {
  var fs: typeof import('node:fs') = require('fs'), os: typeof import('node:os') = require('os'),
    root = '/proc/', entries: ProcEntry[] = [], hz;
  var aux = fs.readFileSync(root + 'self/auxv'), word = /64/.test(process.arch) ? 8 : 4;
  function number(i: number) { return os.endianness() === 'LE' ? aux.readUInt32LE(i) : aux.readUInt32BE(i + word - 4); }
  for (var i = 0; i < aux.length; i += word * 2) if (number(i) === 17) hz = number(i + word);
  fs.readdirSync(root).forEach(function(pid) {
    if (!/^\d+$/.test(pid) || +pid === process.pid) return;
    try {
      var cmd = fs.readFileSync(root + pid + '/cmdline', 'utf8').trim().split(/[\s\0]+/);
      var stat = fs.readFileSync(root + pid + '/stat', 'utf8');
      var entry = { pid: pid, parent: stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[1], cmd: cmd, gpuThreads: [] as string[] };
      entries.push(entry);
      if (/^(WebAppMgr|WebAppManager|gwam)$/i.test(cmd[0].split('/').pop()!) && cmd.indexOf('--in-process-gpu') >= 0) {
        fs.readdirSync(root + pid + '/task').forEach(function(tid) {
          if (/^(VizCompositorTh|CrGpuMain)/.test(fs.readFileSync(root + pid + '/task/' + tid + '/comm', 'utf8')))
            entry.gpuThreads.push(tid);
        });
      }
    } catch (e) { /* procfs races */ }
  });
  var procs = select(appId, entries).filter(function(role) { return role[1] === 'renderer'; });
  if (!hz) throw Error('Missing clock tick rate');
  var ids: string[] = [];
  try { ids.push(fs.readFileSync('/etc/machine-id', 'utf8').trim()); } catch (e) { /* optional on webOS */ }
  var interfaces = os.networkInterfaces();
  Object.keys(interfaces).forEach(function(name) {
    interfaces[name]!.forEach(function(a) {
      if (!a.internal && a.mac && a.mac !== '00:00:00:00:00:00' && ids.indexOf(a.mac) < 0) ids.push(a.mac);
    });
  });
  if (!ids.some(Boolean)) throw Error('No stable device identity');
  var deviceDigest = require('crypto').createHash('sha256').update(JSON.stringify([ids.sort(), os.release(), process.arch])).digest('hex');
  console.log(JSON.stringify({ procs: procs, hz: hz, deviceDigest: deviceDigest }));
  function tick() {
    var counts = procs.map(function(p) {
      var text = fs.readFileSync(root + p[0] + '/stat', 'utf8');
      var fields = text.slice(text.lastIndexOf(')') + 2).trim().split(/\s+/);
      return [+fields[11] + (+fields[12]), fields[19]];
    });
    console.log(JSON.stringify([Date.now(), counts]));
  }
  tick();
  var timer = setInterval(tick, 50);
  setTimeout(function() { clearInterval(timer); }, duration);
}

export function samplerSource(n: number) {
  const duration = n * timing.intervalMs + timing.settleMs + timing.idleMs + timing.tailMs + 4000;
  return `(${sample})(${JSON.stringify(app)},${duration},${selectProcesses})`;
}

function sampler(n: number, env: NodeJS.ProcessEnv) {
  const source = samplerSource(n);
  const child = spawn(tv, ['run', `node -e '${source.replace(/'/g, "'\\''")}'`],
    { env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 90000 });
  let head: CpuHeader & { deviceDigest: string }, failed = false;
  const rows: CpuRow[] = [];
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      if (line.startsWith('{"procs":')) head = JSON.parse(line);
      else if (/^\[\d+,/.test(line)) rows.push(JSON.parse(line));
    } catch { failed = true; }
  });
  const done = new Promise<void>(resolve => {
    child.once('error', () => { failed = true; resolve(); });
    child.once('close', code => { if (code !== 0) failed = true; resolve(); });
  });
  return { rows, get head() { return head; }, done, ready: () => wait(() => {
    check(!failed, 'CPU sampler failed'); return head && rows.length;
  }), verify: () => check(!failed, 'CPU sampler failed') };
}

export function cpuCounters(rows: CpuRow[], { procs, hz }: CpuHeader, hit: Hit) {
  let a = rows.length - 1;
  while (a >= 0 && !(rows[a][0] <= hit.times[0])) a--;
  const b = rows.findIndex(r => r[0] >= hit.end);
  check(a >= 0 && b > a && hit.end > hit.times[0] && hz > 0, 'Unbracketed CPU samples');
  const byRole: Partial<Record<Role[1], number>> = {};
  for (let j = a + 1; j <= b; j++) {
    const gap = rows[j][0] - rows[j - 1][0];
    check(gap > 0 && gap <= 100, 'Gap in CPU samples');
    const fraction = (Math.min(hit.end, rows[j][0]) - Math.max(hit.times[0], rows[j - 1][0])) / gap;
    procs.forEach(([, role], i) => {
      const [start, id] = rows[j - 1][1][i], [end, lastId] = rows[j][1][i];
      check(id === lastId && Number.isFinite(end - start) && end >= start, 'Process changed during measurement');
      byRole[role] = (byRole[role] || 0) + (end - start) * fraction * 1000 / hz;
    });
  }
  return byRole;
}

async function trace(client: Client) {
  const events: TraceEvent[] = [];
  let finish!: (info: { dataLossOccurred?: boolean }) => void;
  const done = new Promise<{ dataLossOccurred?: boolean }>(r => { finish = r; });
  const offDone = client.on('Tracing.tracingComplete', finish);
  const off = client.on('Tracing.dataCollected', ({ value }) => {
    for (const event of value) events.push(event);
  });
  try { await boundedCall(client, 'Tracing.start', { categories: traceCategories.join(','), options: 'record-as-much-as-possible' }); }
  catch (error) {
    offDone(); off();
    if (/not found|wasn't found|not supported|unknown method|-32601/i.test(String(error))) return null;
    throw error;
  }
  return async () => {
    try {
      await boundedCall(client, 'Tracing.end');
      const info = await bounded(done, 30000, 'Tracing');
      check(!info.dataLossOccurred, 'Incomplete TV trace');
      return events;
    } finally { offDone(); off(); }
  };
}

async function runningHash(client: Client) {
  const ids = new Set<string>();
  const off = client.on('Debugger.scriptParsed', ({ url, scriptId }) => { if (/\/js\/app\.js(?:[?#]|$)/.test(url)) ids.add(scriptId); });
  try {
    await boundedCall(client, 'Debugger.enable');
    await wait(() => ids.size, 4000);
    check(ids.size === 1, 'Ambiguous running app.js');
    return sha((await boundedCall(client, 'Debugger.getScriptSource', { scriptId: [...ids][0] })).scriptSource);
  } finally { off(); await boundedCall(client, 'Debugger.disable'); }
}

type Driver = ReturnType<typeof renderDriver>;

interface TvSceneTools {
  driver: Pick<Driver, 'arm' | 'finish' | 'probe'>;
  press: (...keys: RenderKey[]) => Promise<void>;
  open: Driver['open'];
  holdOverlay: (selector: string) => Promise<void>;
  startCpu: () => ReturnType<typeof sampler>;
  verifyDevice: (digest: string) => void;
  startTrace: () => ReturnType<typeof trace>;
}

class CadenceError extends MeasurementError {}

async function pacedPass<T>(name: string, pass: string, sample: () => Promise<T>) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await sample();
    } catch (error) {
      if (!(error instanceof CadenceError) || attempt >= 3) throw error;
      console.warn(`${name}: discarding mistimed ${pass} pass ${attempt}`);
    }
  }
}

export async function collectTvScene(name: string, keys: number,
  { driver, press, open, holdOverlay, startCpu, verifyDevice, startTrace }: TvSceneTools): Promise<TvScene> {
  const play = async (scene: Awaited<ReturnType<Driver['open']>>) => {
    // Physical setup keys hide the TV pointer, releasing the overlay's auto-hide timer.
    if (name === 'sidebar') await holdOverlay('.player-sidebar.visible .sidebar-channel-title');
    if (name === 'menu' || name === 'aspect') await holdOverlay('#player-menu.visible .menu-header');
    await driver.arm(scene);
    await press(...scene.keys);
    const hit = await driver.finish();
    if (!paced(hit.dispatches, timing.intervalMs)) throw new CadenceError('Invalid render key cadence');
    return hit;
  };
  const result = await pacedPass<TvScene>(name, 'CPU', async () => {
    const scene = await open(name, keys);
    const cpu = startCpu();
    try {
      await cpu.ready();
      verifyDevice(cpu.head.deviceDigest);
      const hit = await play(scene);
      const rows = cpu.rows;
      await wait(() => rows[rows.length - 1]?.[0] >= hit.end, 2000);
      const rendererMs = cpuCounters(rows, cpu.head, hit).renderer;
      check(rendererMs !== undefined, 'Missing renderer CPU measurement');
      return { path: hit.path, dispatches: hit.dispatches, rendererMs, traceDispatches: null, trace: unavailableTrace };
    } finally {
      await cpu.done;
      cpu.verify();
    }
  });

  return pacedPass(name, 'trace', async () => {
    const replay = await open(name, keys);
    const stop = await startTrace();
    if (!stop) return result;
    let events: TraceEvent[];
    try {
      const hit = await play(replay);
      check(hit.path === result.path, 'Render focus trajectory changed');
      await driver.probe();
    } finally {
      events = await stop();
    }
    // A fresh fixture may have a new renderer PID.
    const marks = events.filter(e => e.name === 'render-end' && e.cat?.split(',').includes('blink.user_timing'));
    check(marks.length <= 1, 'Ambiguous TV renderer');
    const renderer = events.filter(e => e.pid === marks[0]?.pid);
    const times = dispatchTimes(renderer);
    if (times.length) {
      if (!paced(times, timing.intervalMs)) throw new CadenceError('Invalid trace dispatch cadence');
      result.traceDispatches = times;
      result.trace = analyzeTrace(renderer, keys);
    }
    return result;
  });
}

export async function focusRenderChannel(
  evaluate: (expression: string) => Promise<'channel' | 'group' | 'pending'>, press: TvSceneTools['press'],
) {
  // A slow first load can focus the group rail before the channel rows arrive.
  let attempts = 0;
  await wait(async () => {
    const state = await evaluate(`(() => {
      const view = document.querySelector('#view-channels:not(.hidden)');
      if (!document.hasFocus() || !view?.querySelector('.channel-item .channel-now')?.textContent) return 'pending';
      if (view.querySelector('.channel-item.focused')) return 'channel';
      return view.querySelector('.group-item.focused') ? 'group' : 'pending';
    })()`);
    if (state === 'group' && attempts < 2) {
      attempts++;
      await press('ArrowRight');
    }
    return state === 'channel';
  }, 30000);
}

async function measure(client: Client, env: NodeJS.ProcessEnv, fixture: string, launch: () => Promise<void>,
  expected: Expected, plan: ReturnType<typeof renderPlan>, stopped?: StoppedScenes): Promise<TvRound> {
  const ev = async <T = unknown>(expression: string): Promise<T> => {
    const { result, exceptionDetails } = await boundedCall(client, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    check(!exceptionDetails, 'Page probe failed'); return result.value;
  };
  const names = { ArrowDown: 'down', ArrowUp: 'up', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'ok' };
  const press = async (...keys: RenderKey[]) => {
    // The evdev backend holds each key for 50 ms before applying its gap.
    await run(tv, ['input', 'key', ...keys.map(k => names[k]), '--gap', String(timing.intervalMs - 50)], { env, timeout: 90000 });
  };
  const driver = renderDriver((method, params) => boundedCall(client, method, params), fixture, press);
  const holdOverlay = async (selector: string) => {
    // Move off the exact midpoint used during setup so Chromium delivers a fresh mousemove.
    const point = await ev<{ x: number; y: number }>(`(() => {
      const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: r.left + r.width / 2 + 2, y: r.top + r.height / 2 };
    })()`);
    await boundedCall(client, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  };
  const results: Record<string, TvScene> = {};
  let identity: string | undefined, context: string | undefined;
  let deviceDigest: string | undefined;
  async function open(name: string) {
    await launch();
    const info = await ev<{ id: string; version: string }>(`fetch('appinfo.json').then(r => r.json())`);
    check(info.id === app && /^\d+\.\d+\.\d+$/.test(info.version), 'Unexpected running app');
    check(!identity || identity === info.version, 'Executing app changed');
    identity = info.version;
    check(await runningHash(client) === expected.appJsSha256, 'Wrong executing app.js');
    const settings = await ev<string>(`JSON.stringify([navigator.userAgent, innerWidth, innerHeight, devicePixelRatio,
      document.documentElement.dataset.animation])`);
    check(!context || context === settings, 'Render environment changed');
    context = settings;
    check(await ev(`window.__renderFixture === 'benchmark-render' && innerWidth === ${viewport.width}
      && innerHeight === ${viewport.height} && document.documentElement.dataset.animation === 'reduced'`),
    'Unexpected render environment');
    await focusRenderChannel(ev, press);
    return driver.open(name, plan.keys);
  }
  function verifyDevice(digest: string) {
    check(/^[0-9a-f]{64}$/.test(digest), 'Missing benchmark fingerprint');
    check(!deviceDigest || deviceDigest === digest, 'Device changed during measurement');
    deviceDigest = digest;
  }
  for (const name of plan.selected) {
    if (stopped?.has(name)) continue;
    results[name] = await collectTvScene(name, plan.keys, { driver, press, open, holdOverlay, verifyDevice,
      startCpu: () => sampler(plan.keys, env), startTrace: () => trace(client) });
  }
  check(identity, 'Missing render scenes');
  // The fingerprint still covers the full ordered workload on shorter rounds.
  const paths = plan.selected.map(name => [name, stopped?.get(name)?.path ?? results[name].path]);
  return { version: identity, appJsSha256: expected.appJsSha256, scenes: results,
    fingerprint: sha(JSON.stringify(['tv-render-v3', renderFixtureHash(), deviceDigest, context, timing, paths])) };
}

type Connection = { client: Client; close(): void };
interface DeviceOptions {
  execute?: (exe: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number }) => Promise<{ stdout: string }>;
  connect?: (options: { appId: string; device: string; host: string; port: number; target: string;
    targetSelection: string; inspectorTimeoutMs: number }) => Promise<Connection>;
  collect?: (client: Client, env: NodeJS.ProcessEnv, expected?: Expected) => Promise<TvRound>;
}

export async function deviceTools(device: string, {
  execute = run, connect = connectCdpWithAresFallback, collect,
}: DeviceOptions = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, TV_DEVICE: device };
  const cli = async (exe: string, args: string[]) => (await execute(exe, args, { env, timeout: 90000 })).stdout;
  const resolveTarget = async () => {
    const profiles: { name: string; deviceinfo?: { ip?: string; port?: number } }[] =
      JSON.parse(await cli('ares-setup-device', ['-F', '-j']));
    const p = profiles.find(p => p.name === device)?.deviceinfo;
    check(p?.ip, 'Explicit TV_DEVICE not configured'); return { ip: p.ip, port: p.port };
  };
  const target = await resolveTarget();
  const verifyTarget = async () => {
    const p = await resolveTarget(); check(p.ip === target.ip && p.port === target.port, 'Configured TV changed');
  };
  const launch = (...args: string[]) => cli('ares-launch', ['-d', device, ...args]);
  const running = async () => (await launch('--running')).split(/\s+/).includes(app);
  return {
    install: async (path: string) => { await verifyTarget(); await cli('ares-install', ['-d', device, path]); },
    round: async (expected?: Expected) => {
      await verifyTarget();
      if (expected) {
        if (await running()) await launch('--close', app);
        await wait(async () => !await running());
        await launch(app);
      } else {
        check(await running(), 'Open the app before measuring TV rendering');
      }
      let connection: Connection | undefined;
      try {
        await wait(async () => {
          try {
            connection = await connect({ appId: app, device, host: target.ip, port: Number(env.TV_CDP_PORT ?? '9998'),
              target: app, targetSelection: 'legacy-tv-app', inspectorTimeoutMs: 5000 });
            return true;
          }
          catch { return false; }
        }, 45000);
        const client = connection!.client;
        if (collect) return await collect(client, env, expected);
        return await withRenderServer(target.ip, origin =>
          withRenderFixture<TvRound>(client as TvClient, origin, preload(origin), (reset, appJsSha256) =>
            measure(client, env, origin, reset, expected ?? { appJsSha256 }, { ...defaults, selected: scenes }),
          expected?.appJsSha256));
      } finally { connection?.close(); }
    },
  };
}

const fileIO = {
  bundle, deviceTools,
  save: async (name: string, report: unknown) => {
    await mkdir(out, { recursive: true });
    await writeFile(resolve(out, name), JSON.stringify(report, null, 2) + '\n');
  },
};

function checkDevice(device: string | undefined): asserts device is string {
  check(typeof device === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(device), 'Explicit TV_DEVICE required');
}

async function withRenderServer<T>(host: string, work: (origin: string) => Promise<T>) {
  const address = await resolveLocalAddress(host);
  // Channel identity includes the media URL; a random port changes the focus fingerprint.
  const port = Number(process.env.BENCHMARK_SERVER_PORT ?? 38197);
  const origin = `http://${formatUrlHost(address)}:${port}`;
  const { playlist, xml, audio } = renderAssets(origin);
  const server = createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/list.m3u') res.writeHead(200, { 'Content-Type': 'application/x-mpegurl' }).end(playlist);
    else if (req.url === '/guide.xml') res.writeHead(200, { 'Content-Type': 'application/xml' }).end(xml);
    else if (/^\/\d+\.wav$/.test(req.url ?? '')) {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(Number(range[2]), audio.length - 1) : audio.length - 1;
      if (start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${audio.length}` }).end();
        return;
      }
      if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${audio.length}`);
      res.writeHead(range ? 206 : 200, {
        'Accept-Ranges': 'bytes', 'Content-Type': 'audio/wav', 'Content-Length': end - start + 1,
      }).end(audio.subarray(start, end + 1));
    } else res.writeHead(404).end();
  });
  server.listen(port, address);
  await once(server, 'listening');
  try {
    return await work(origin);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

export function guardRenderStorage(origin: string) {
  // These durable stores are outside the profile backup. The synthetic
  // workload must neither edit them nor overwrite the backup marker.
  const transaction = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (stores, mode, options) {
    const names = typeof stores === 'string' ? [stores] : Array.from(stores);
    if (mode === 'readwrite' && names.some(name =>
      ['favorites', 'watchlist', 'online-sub-picks', 'user-meta'].includes(name))) {
      throw Error('Unexpected persistent render write');
    }
    return transaction.call(this, stores, mode, options);
  };
  // Native media requests do not necessarily pass through browser fetch.
  for (const prototype of [HTMLMediaElement.prototype, HTMLSourceElement.prototype]) {
    const src = Object.getOwnPropertyDescriptor(prototype, 'src');
    if (!src?.set) throw Error('Cannot isolate media playback');
    Object.defineProperty(prototype, 'src', {
      ...src,
      set(value: string) {
        if (value && value !== `${origin}/1.wav`) throw Error('Unexpected render media URL');
        src.set!.call(this, value);
      },
    });
  }
  window.__renderFixture = 'benchmark-render';
}

export function preload(origin: string) {
  return `(${isolateProfileSync})(${JSON.stringify(ROUTES)}); (${guardRenderStorage})(${JSON.stringify(origin)});
    (${fixRenderClock})(${renderNow});`;
}

type CollectRounds = (round: (stopped: StoppedScenes) => Promise<TvRound>) => Promise<TvRound[]>;

async function isolatedRounds(device: string, collect: CollectRounds, plan: ReturnType<typeof renderPlan>) {
  const { name, host } = configuredDevice();
  check(name === device, 'Configured TV changed');
  const env = { ...process.env, TV_DEVICE: device };
  // A cold launch could auto-play the user's channel before the backup.
  const active = await run('ares-launch', ['-d', device, '--running'], { env, timeout: 15000 });
  check(active.stdout.split(/\s+/).includes(app), 'Open the app before measuring TV rendering');
  return withRenderServer(host, origin => withTv(app, client => {
    return withRenderFixture(client, origin, preload(origin), (launch, appJsSha256) =>
      collect(stopped => measure(client as Client, env, origin, launch, { appJsSha256 }, plan, stopped)));
  }));
}

export async function runInstalledTv(device: string, isolate = isolatedRounds, gate?: RenderGate) {
  checkDevice(device);
  const plan = renderPlan();
  const adaptive = adaptiveRender(plan.keys);
  const stopped = new Map<string, { path: string; count: number }>();
  let rounds: TvRound[];
  try {
    rounds = await isolate(device, async sample => {
      const results: TvRound[] = [];
      for (let i = 0; i < plan.rounds; i++) {
        const round = await sample(stopped);
        if (i) {
          check(round.appJsSha256 === results[0].appJsSha256 && round.version === results[0].version, 'Executing app changed');
          check(round.fingerprint === results[0].fingerprint, 'Benchmark fingerprint changed');
        }
        results.push(round);
        if (adaptive && results.length >= 3 && results.length < plan.rounds) {
          for (const name of plan.selected) {
            if (!stopped.has(name) && stableTvScene(results, name, plan.keys, gate)) {
              stopped.set(name, { path: round.scenes[name].path, count: results.length });
            }
          }
          if (stopped.size === plan.selected.length) break;
        }
      }
      return results;
    }, plan);
  } catch (error) {
    // Transport errors may contain inspected page data.
    if (error instanceof MeasurementError || error instanceof TvReportError) throw error;
    throw new MeasurementError('TV render failed; no report written. Check the fixture and run npm run bench -- cleanup --tv if needed.');
  }
  return summarizeTv(rounds, plan, stopped);
}

export async function runTv(argv: string[], device: string | undefined, io = fileIO) {
  checkDevice(device);
  const dry = argv.length === 1 && argv[0] === '--dry-run';
  check(dry || (argv.length === 3 && argv[0] === '--install-pair' && argv.slice(1).every(p => p.endsWith('.ipk'))),
    'Expected --dry-run or --install-pair BASE.ipk OPT.ipk');
  const files = argv.slice(1).map(p => resolve(p)), packages = files.map(p => io.bundle(p));
  check(dry || packages[0].appJsSha256 !== packages[1].appJsSha256, 'Indistinguishable packages');
  const tools = await io.deviceTools(device);
  const installed = await tools.round();
  const fingerprint = installed.fingerprint;
  check(typeof fingerprint === 'string' && /^[a-f0-9]{64}$/.test(fingerprint), 'Missing benchmark fingerprint');
  if (dry) return io.save('tv-render-dry-run.json', { formatVersion: 3, mode: 'dry-run', status: 'complete', rounds: [installed] });
  const report: TvReport = { formatVersion: 3, mode: 'compare', status: 'complete', dryRun: { status: 'complete', fingerprint }, packages, rounds: [] };
  for (let round = 1; round <= defaults.rounds; round++) {
    for (const [i, label] of ['base', 'opt'].entries()) {
      check(io.bundle(files[i]).ipkSha256 === packages[i].ipkSha256, 'Package changed after preflight');
      await tools.install(files[i]);
      const result = await tools.round(packages[i]);
      check(result.appJsSha256 === packages[i].appJsSha256, 'Wrong executing app.js');
      check(result.fingerprint === fingerprint, 'Benchmark fingerprint changed');
      report.rounds.push({ label, round, ...result });
    }
  }
  importTv(report, 'opt');
  await io.save('tv-render-raw.json', report);
}
