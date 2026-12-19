import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectCdpWithAresFallback } from '../scripts/cdp-client.mjs';
import { bounded, boundedCall } from './app-teardown.mjs';
import { importTv, TV_KEYS_PER_ROUND } from './render-tv.mjs';

const app = 'com.lennylxx.iptv';
const tv = fileURLToPath(new URL('../scripts/tv.sh', import.meta.url));
const out = fileURLToPath(new URL('../test-output/benchmarks/', import.meta.url));
const run = promisify(execFile);
const sha = data => createHash('sha256').update(data).digest('hex');
export class MeasurementError extends Error {}
const check = (ok, reason) => { if (!ok) throw new MeasurementError(reason); };
const selectors = {
  live: '#view-channels .channel-item[data-channel-index].focused',
  groups: '#view-channels .group-item.focused',
  settings: '#view-settings .settings-nav-item.focused',
  sidebar: '#player-sidebar.visible .sidebar-ch-item.focused',
  guide: '#view-epg .epg-channel-item.focused,#view-epg .epg-tl-focus.focused',
};

async function wait(checkReady, timeout = 12000) {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) if (await checkReady()) return;
  throw new MeasurementError('Timed out waiting for TV measurement');
}

function bundle(path) {
  const member = (name, entry) => {
    const options = { maxBuffer: 128 << 20, stdio: ['pipe', 'pipe', 'pipe'] };
    const input = execFileSync('tar', ['-xOf', path, name], options);
    return execFileSync('tar', ['-xzOf', '-', entry], { ...options, input });
  };
  check(member('control.tar.gz', './control').toString().split(/\r?\n/).some(s => s.trim() === `Package: ${app}`),
    'Unexpected package ID');
  return { ipkSha256: sha(readFileSync(path)), appJsSha256: sha(member('data.tar.gz', `usr/palm/applications/${app}/js/app.js`)) };
}

// Both functions run on the TV's Node 0.12. Unknown GPU ownership is unmeasured.
export function selectProcesses(appId, entries) {
  function has(p, arg) { return p.cmd.indexOf(arg) >= 0; }
  var renderers = entries.filter(function(p) { return has(p, '--type=renderer') && has(p, '--app-id=' + appId); });
  if (renderers.length !== 1) throw Error('Missing unique renderer');
  var p = renderers[0], roles = [[p.pid, 'renderer']], byPid = {};
  entries.forEach(function(e) { byPid[e.pid] = e; });
  for (var depth = 0; depth < 16 && (p = byPid[p.parent]); depth++) {
    if (!/^(WebAppMgr|WebAppManager|gwam)$/i.test(p.cmd[0].split('/').pop()) ||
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

function sample(appId, duration, select) {
  var fs = require('fs'), os = require('os'), root = '/proc/', entries = [], hz;
  var aux = fs.readFileSync(root + 'self/auxv'), word = /64/.test(process.arch) ? 8 : 4;
  function number(i) { return os.endianness() === 'LE' ? aux.readUInt32LE(i) : aux.readUInt32BE(i + word - 4); }
  for (var i = 0; i < aux.length; i += word * 2) if (number(i) === 17) hz = number(i + word);
  fs.readdirSync(root).forEach(function(pid) {
    if (!/^\d+$/.test(pid) || +pid === process.pid) return;
    try {
      var cmd = fs.readFileSync(root + pid + '/cmdline', 'utf8').trim().split(/[\s\0]+/);
      var stat = fs.readFileSync(root + pid + '/stat', 'utf8');
      var entry = { pid: pid, parent: stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[1], cmd: cmd, gpuThreads: [] };
      entries.push(entry);
      if (/^(WebAppMgr|WebAppManager|gwam)$/i.test(cmd[0].split('/').pop()) && cmd.indexOf('--in-process-gpu') >= 0) {
        fs.readdirSync(root + pid + '/task').forEach(function(tid) {
          if (/^(VizCompositorTh|CrGpuMain)/.test(fs.readFileSync(root + pid + '/task/' + tid + '/comm', 'utf8')))
            entry.gpuThreads.push(tid);
        });
      }
    } catch (e) { /* procfs races */ }
  });
  var procs = select(appId, entries);
  if (!hz) throw Error('Missing clock tick rate');
  var ids = [];
  try { ids.push(fs.readFileSync('/etc/machine-id', 'utf8').trim()); } catch (e) { /* optional on webOS */ }
  var interfaces = os.networkInterfaces();
  Object.keys(interfaces).forEach(function(name) {
    interfaces[name].forEach(function(a) {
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

function sampler(n, env) {
  const source = `(${sample.toString()})(${JSON.stringify(app)},${n * 150 + 8500},${selectProcesses.toString()})`;
  const child = spawn(tv, ['run', `node -e '${source.replace(/'/g, "'\\''")}'`],
    { env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 90000 });
  let head, failed = false;
  const rows = [];
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      if (line.startsWith('{"procs":')) head = JSON.parse(line);
      else if (/^\[\d+,/.test(line)) rows.push(JSON.parse(line));
    } catch { failed = true; }
  });
  const done = new Promise(resolve => {
    child.once('error', () => { failed = true; resolve(); });
    child.once('close', code => { if (code !== 0) failed = true; resolve(); });
  });
  return { rows, get head() { return head; }, done, ready: () => wait(() => {
    check(!failed, 'CPU sampler failed'); return head && rows.length;
  }), verify: () => check(!failed, 'CPU sampler failed') };
}

export function cpuCounters(rows, { procs, hz }, hit) {
  const a = rows.findLastIndex(r => r[0] <= hit.times[0]);
  const b = rows.findIndex(r => r[0] >= hit.end);
  check(a >= 0 && b > a && hit.end > hit.times[0] && hz > 0, 'Unbracketed CPU samples');
  const byRole = {};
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

// Hash row content on the page after the timed window, not in the key handler.
export function arm(selector, n) {
  var times = [], positions = [], path = [], end;
  var size = function(s) { var e = document.querySelector(s); return e && e.style ? e.style.height : ''; };
  var context = [selector, navigator.userAgent, window.innerWidth, window.innerHeight, window.devicePixelRatio,
    size('.channel-list-spacer'), size('.group-list-spacer')];
  function row() {
    var e = document.querySelector(selector);
    if (!e) return null;
    var content = e;
    if (e.classList.contains('epg-tl-focus')) {
      content = document.querySelector('#view-epg .epg-channel-item.selected') || e;
    }
    var animation = document.documentElement.dataset.animation;
    if (['reduced', 'essential', 'full'].indexOf(animation) < 0) return null;
    path.push([animation, content.getAttribute('data-key'), content.getAttribute('data-channel-key'),
      content.getAttribute('data-group'), content.textContent.trim().replace(/\s+/g, ' ')]);
    if (content !== e || e.classList.contains('epg-tl-focus')) {
      var band = document.querySelector('.tl-band'); return band ? band.style.transform : e.style.cssText;
    }
    if (e.hasAttribute('data-settings-target')) return Array.prototype.indexOf.call(document.querySelectorAll('#view-settings .settings-nav-item'), e);
    return e.getAttribute('data-list-position') || e.getAttribute('data-group-position') ||
      e.getAttribute('data-sidebar-pos') || e.getAttribute('data-channel-idx') || e.getAttribute('data-channel-index');
  }
  function onKey(e) {
    if (e.keyCode !== 40 || !e.isTrusted) return;
    times.push(Date.now()); positions.push(row());
    if (positions[positions.length - 1] === null) { e.preventDefault(); e.stopImmediatePropagation(); }
    if (times.length === 1) performance.mark('iptvPerfStart');
    if (times.length === n) setTimeout(function() { end = Date.now(); performance.mark('iptvPerfEnd'); }, 150);
  }
  window.addEventListener('keydown', onKey, true);
  window.__iptvPerfFinish = function() {
    window.removeEventListener('keydown', onKey, true); delete window.__iptvPerfFinish;
    positions.push(row());
    var valid = positions.every(function(p, i) { return p !== null && (!i || p !== positions[i - 1]); });
    var bytes = new TextEncoder().encode(JSON.stringify([context, positions, path]));
    return crypto.subtle.digest('SHA-256', bytes).then(function(hash) {
      var hex = Array.prototype.map.call(new Uint8Array(hash), function(v) { return ('0' + v.toString(16)).slice(-2); }).join('');
      return { times: times, end: end, valid: valid, pathDigest: hex };
    });
  };
}

async function trace(client) {
  const counters = [], marks = [];
  let finish;
  const done = new Promise(r => { finish = r; });
  const offDone = client.on('Tracing.tracingComplete', finish);
  const off = client.on('Tracing.dataCollected', ({ value }) => {
    for (const { name, pid, ts, ph } of value) {
      if (name === 'DrawFrame' && ['X', 'B', 'I', 'i'].includes(ph)) counters.push([pid, ts]);
      if (name === 'iptvPerfStart' || name === 'iptvPerfEnd') marks.push([pid, ts, name]);
    }
  });
  try { await boundedCall(client, 'Tracing.start', { categories: 'blink.user_timing,cc,devtools.timeline,disabled-by-default-devtools.timeline.frame' }); }
  catch { offDone(); off(); return async () => null; }
  return async pid => {
    try {
      await boundedCall(client, 'Tracing.end');
      const info = await bounded(done, 7000, 'Tracing');
      const mark = name => marks.find(m => m[0] === pid && m[2] === name)?.[1];
      const a = mark('iptvPerfStart'), b = mark('iptvPerfEnd');
      if (info?.dataLossOccurred || !(b > a) || !counters.some(c => c[0] === pid)) return null;
      return counters.filter(c => c[0] === pid && a <= c[1] && c[1] <= b).length;
    } catch { return null; } finally { offDone(); off(); }
  };
}

async function runningHash(client) {
  const ids = new Set();
  const off = client.on('Debugger.scriptParsed', ({ url, scriptId }) => { if (/\/js\/app\.js(?:[?#]|$)/.test(url)) ids.add(scriptId); });
  try {
    await boundedCall(client, 'Debugger.enable');
    await wait(() => ids.size, 4000);
    check(ids.size === 1, 'Ambiguous running app.js');
    return sha((await boundedCall(client, 'Debugger.getScriptSource', { scriptId: [...ids][0] })).scriptSource);
  } finally { off(); await boundedCall(client, 'Debugger.disable'); }
}

export async function collectParts(count, available, rewind, burst) {
  const parts = [];
  for (let left = count; left > 0;) {
    let room = await available();
    if (room === 0) { await rewind(); room = await available(); }
    check(Number.isSafeInteger(room) && room > 0, 'Not enough navigable rows');
    const n = Math.min(left, room);
    parts.push(await burst(n)); left -= n;
  }
  return parts;
}

async function measure(client, env, expected) {
  const ev = async expression => {
    const { result, exceptionDetails } = await boundedCall(client, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    check(!exceptionDetails, 'Page probe failed'); return result.value;
  };
  const has = s => ev(`!!document.querySelector(${JSON.stringify(s)})`);
  const input = (...args) => run(tv, ['input', ...args], { env, timeout: 90000 });
  const key = (...keys) => input('key', ...keys, '--gap', '100');
  const tap = s => input('tap', s, '--settle=150');
  const { live, groups, settings, sidebar, guide } = selectors;
  async function section(id, selector) {
    const view = `#view-${id === 'live' ? 'channels' : id}:not(.hidden)`;
    if (!await has(view)) await tap(`.tab-bar-item[data-section="${id}"]`);
    await wait(() => has(view));
    for (let i = 0; i < 4 && !await has(selector); i++) {
      await key(id === 'settings' && await has('#view-settings .focused') ? 'left' : 'down');
    }
    await wait(() => has(selector));
  }
  const position = (s, attr) => ev(`Number(document.querySelector('${s}').dataset.${attr})`);
  const up = n => {
    check(Number.isSafeInteger(n) && n > 0, 'Invalid row position');
    return key(...Array(Math.min(n, 60)).fill('up'));
  };
  async function firstLive() {
    await section('live', `${groups},${live}`);
    if (!await has(groups)) await key('left');
    const all = '#view-channels [data-group="builtin:all"]';
    await wait(async () => { if (await has(all)) return true; await up(await position(groups, 'groupPosition')); });
    await tap(all);
    for (let i = 0; i < 3 && !await has(live); i++) await key('right');
    await wait(async () => { const p = await position(live, 'listPosition'); if (p === 0) return true; await up(p); }, 90000);
  }
  const workload = [];
  let deviceDigest;
  async function burst(s, n) {
    const m = sampler(n, env);
    let stop, armed = false;
    try {
      await m.ready(); stop = await trace(client);
      check(await has(s), 'Focus left measured surface');
      await ev(`(${arm.toString()})(${JSON.stringify(s)},${n})`); armed = true;
      await key(...Array(n).fill('down')); await sleep(220);
      const hit = await ev('window.__iptvPerfFinish()'); armed = false;
      check(hit.valid && hit.times.length === n && hit.end, 'Off-target or incomplete key burst');
      check(/^[0-9a-f]{64}$/.test(hit.pathDigest) && /^[0-9a-f]{64}$/.test(m.head.deviceDigest), 'Missing benchmark fingerprint');
      check(!deviceDigest || deviceDigest === m.head.deviceDigest, 'Device changed during measurement');
      deviceDigest = m.head.deviceDigest;
      workload.push([s, n, hit.pathDigest]);
      const frames = await stop(Number(m.head.procs.find(p => p[1] === 'renderer')[0])); stop = null;
      await wait(() => m.rows.at(-1)?.[0] >= hit.end, 2000);
      const byRole = cpuCounters(m.rows, m.head, hit);
      return { n, byRole, frames, intervals: hit.times.slice(1).map((t, i) => t - hit.times[i]) };
    } finally {
      if (armed) await ev('window.__iptvPerfFinish()').catch(() => {});
      if (stop) await stop(-1);
      await m.done; m.verify();
    }
  }
  await wait(() => has('.tab-bar-item[data-section="live"]'), 30000);
  const identity = await ev(`new Promise(function(ok){var x=new XMLHttpRequest();x.open('GET','appinfo.json');x.onload=function(){var o=JSON.parse(x.responseText);ok(o.id===${JSON.stringify(app)} && o.version)};x.onerror=function(){ok(false)};x.send()})`);
  check(typeof identity === 'string' && /^\d+\.\d+\.\d+$/.test(identity), 'Unexpected running app');
  const appJsSha256 = await runningHash(client);
  check(!expected || expected.appJsSha256 === appJsSha256, 'Wrong executing app.js');
  const scenes = {};
  async function leavePlayer() {
    if (await has(sidebar)) await key('back');
    for (let i = 0; i < 3 && await has('#view-player:not(.hidden)'); i++) await key('back');
    await wait(() => has('#view-channels:not(.hidden)'));
  }
  async function scene(name, count) {
    if (name === 'live' || name === 'sidebar') await firstLive();
    if (name === 'groups') { await key('left'); await wait(() => has(groups)); }
    if (name === 'settings') await section('settings', settings);
    if (name === 'sidebar') {
      await key('ok'); await sleep(300);
      if (!await has('#view-player:not(.hidden)') && await has(live)) await key('ok');
      await wait(() => has('#view-player:not(.hidden)'));
      await wait(() => has('#player-osd.hidden'), 15000);
      await key('left');
      await wait(() => has(sidebar));
    }
    if (name === 'guide') await section('epg', guide);
    const range = () => ev(name === 'settings'
      ? `(function(){var a=document.querySelectorAll('#view-settings .settings-nav-item');return [Array.prototype.indexOf.call(a,document.querySelector('${settings}')),a.length]})()`
      : `(function(){var a=document.querySelectorAll('#view-channels [data-group-position]'),s=document.querySelector('.group-list-spacer'),total=a.length;if(s && a.length>1){var stride=parseFloat(a[1].style.top)-parseFloat(a[0].style.top);if(stride>0)total=Math.round(parseFloat(s.style.height)/stride)}return [Number(document.querySelector('${groups}').dataset.groupPosition),total]})()`);
    const parts = await collectParts(count, async () => {
      if (name !== 'groups' && name !== 'settings') return count;
      const [pos, total] = await range(); check(pos >= 0 && pos < total, 'Missing row position'); return total - pos - 1;
    }, async () => { const [pos] = await range(); if (pos > 0) await up(pos); }, n => burst(selectors[name], n));
    const perKey = get => parts.every(p => Number.isFinite(get(p))) ? parts.reduce((s, p) => s + get(p), 0) / count : null;
    return { parts, metrics: { rendererMsPerKey: perKey(p => p.byRole.renderer), gpuMsPerKey: perKey(p => p.byRole.gpu),
      rendererDrawFramesPerKey: perKey(p => p.frames) } };
  }
  for (const [name, count] of Object.entries(TV_KEYS_PER_ROUND)) {
    try { scenes[name] = await scene(name, count); }
    finally { if (name === 'sidebar' && await has('#view-player:not(.hidden)')) await leavePlayer(); }
  }
  return { version: identity, appJsSha256, scenes, fingerprint: sha(JSON.stringify(['tv-render-v2', deviceDigest, workload])) };
}

export async function deviceTools(device, { execute = run, connect = connectCdpWithAresFallback, collect = measure } = {}) {
  const env = { ...process.env, TV_DEVICE: device };
  const cli = async (exe, args) => (await execute(exe, args, { env, timeout: 90000 })).stdout;
  const resolveTarget = async () => {
    const profiles = JSON.parse(await cli('ares-setup-device', ['-F', '-j']));
    const p = profiles.find(p => p.name === device)?.deviceinfo;
    check(p?.ip, 'Explicit TV_DEVICE not configured'); return { ip: p.ip, port: p.port };
  };
  const target = await resolveTarget();
  const verifyTarget = async () => {
    const p = await resolveTarget(); check(p.ip === target.ip && p.port === target.port, 'Configured TV changed');
  };
  const launch = (...args) => cli('ares-launch', ['-d', device, ...args]);
  const running = async () => (await launch('--running')).split(/\s+/).includes(app);
  return {
    install: async path => { await verifyTarget(); await cli('ares-install', ['-d', device, path]); },
    round: async expected => {
      await verifyTarget();
      const wasRunning = await running();
      if (wasRunning) await launch('--close', app);
      await wait(async () => !await running());
      let connection;
      try {
        await launch(app);
        await wait(async () => {
          try {
            connection = await connect({ appId: app, device, host: target.ip, port: Number(env.TV_CDP_PORT ?? '9998'),
              target: app, targetSelection: 'legacy-tv-app', inspectorTimeoutMs: 5000 });
            return true;
          }
          catch { return false; }
        }, 45000);
        return await collect(connection.client, env, expected);
      } finally {
        try { connection?.close(); }
        finally {
          if (!expected && !wasRunning && await running()) {
            await launch('--close', app); await wait(async () => !await running());
          }
        }
      }
    },
  };
}

const fileIO = {
  bundle, deviceTools,
  save: async (name, report) => {
    await mkdir(out, { recursive: true });
    await writeFile(resolve(out, name), JSON.stringify(report, null, 2) + '\n');
  },
};

export async function runTv(argv, device, io = fileIO) {
  check(typeof device === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(device), 'Explicit TV_DEVICE required');
  const dry = argv.length === 1 && argv[0] === '--dry-run';
  check(dry || (argv.length === 3 && argv[0] === '--install-pair' && argv.slice(1).every(p => p.endsWith('.ipk'))),
    'Expected --dry-run or --install-pair BASE.ipk OPT.ipk');
  const files = argv.slice(1).map(p => resolve(p)), packages = files.map(p => io.bundle(p));
  check(dry || packages[0].appJsSha256 !== packages[1].appJsSha256, 'Indistinguishable packages');
  const tools = await io.deviceTools(device);
  const installed = await tools.round();
  const fingerprint = installed.fingerprint;
  check(typeof fingerprint === 'string' && /^[a-f0-9]{64}$/.test(fingerprint), 'Missing benchmark fingerprint');
  if (dry) return io.save('tv-render-dry-run.json', { formatVersion: 2, mode: 'dry-run', status: 'complete', rounds: [installed] });
  const report = { formatVersion: 2, mode: 'compare', status: 'complete', dryRun: { status: 'complete', fingerprint }, packages, rounds: [] };
  for (let round = 1; round <= 3; round++) {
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
