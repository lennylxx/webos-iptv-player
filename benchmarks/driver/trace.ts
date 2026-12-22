interface LayerTree {
  source_frame_number: number;
  layers: {
    layer_id?: number;
    pictures?: { id_ref: string }[];
    invalidation?: number[];
    visible_rect?: number[];
  }[];
}

export interface TraceEvent {
  name: string;
  ts: number;
  pid: number;
  tid: number;
  ph: string;
  cat?: string;
  dur?: number;
  tdur?: number;
  args?: { data?: { type?: string }; snapshot?: { active_tree?: LayerTree } };
}

export const traceCategories = [
  'blink.user_timing',
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
  'disabled-by-default-devtools.timeline.layers',
  'disabled-by-default-blink.invalidation',
  'cc',
];

const script = new Set([
  'FunctionCall', 'EvaluateScript', 'RunMicrotasks', 'FireAnimationFrame', 'TimerFire', 'EventDispatch',
]);
const byTime = (a: TraceEvent, b: TraceEvent) => a.ts - b.ts;
const rect = (a?: number[]): a is number[] => Array.isArray(a) && a.length === 4 && a.every(Number.isFinite) && a[2] >= 0 && a[3] >= 0;

function visibleDamage(snapshots: TraceEvent[], start: number) {
  const frames = new Set<number>();
  let previous: Map<number, string[]> | undefined, baseline = false, active = false, regions = false, pixels = 0;
  for (const e of snapshots.sort(byTime)) {
    const tree = e.args!.snapshot!.active_tree!;
    if (!Number.isInteger(tree.source_frame_number) || !Array.isArray(tree.layers)) return null;
    if (e.ts >= start) active = true;
    if (frames.has(tree.source_frame_number)) continue;
    frames.add(tree.source_frame_number);
    const pictures = new Map<number, string[]>();
    for (const layer of tree.layers) {
      if (!layer.pictures) continue;
      if (!Array.isArray(layer.pictures) || !layer.pictures.every(p => p?.id_ref != null) ||
          layer.layer_id == null) return null;
      const ids = layer.pictures.map(p => p.id_ref);
      pictures.set(layer.layer_id, ids);
      const old = previous?.get(layer.layer_id);
      const region = layer.invalidation;
      if (region == null) continue;
      if (!Array.isArray(region) || region.length % 4) return null;
      regions = true;
      if (e.ts < start || (old && old.length === ids.length && old.every((id, i) => id === ids[i]))) continue;
      if (!region.length) continue;
      if (!rect(layer.visible_rect)) return null;
      const [vx, vy, vw, vh] = layer.visible_rect;
      // cc Region rectangles are already disjoint, in the visible_rect coordinate system.
      for (let i = 0; i < region.length; i += 4) {
        const r = region.slice(i, i + 4);
        if (!rect(r)) return null;
        const [x, y, w, h] = r;
        pixels += Math.max(0, Math.min(x + w, vx + vw) - Math.max(x, vx)) *
          Math.max(0, Math.min(y + h, vy + vh) - Math.max(y, vy));
      }
    }
    if (e.ts < start && pictures.size) baseline = true;
    previous = pictures;
  }
  return baseline && active && regions ? pixels : null;
}

// Renderer-main Layout fully nested in a script/dispatch slice, not UpdateLayoutTree.
// Charge thread CPU (not elapsed time), prorate boundary crossings, and skip nested Layout.
function forcedLayout(slices: (TraceEvent & { dur: number })[], start: number, end: number) {
  const scripts: number[] = [];
  let coveredUntil = -Infinity, cpu = 0, sawTimedLayout = false;
  for (const e of slices.sort((a, b) => byTime(a, b) || b.dur - a.dur)) {
    const stop = e.ts + e.dur;
    while (scripts.length && scripts[scripts.length - 1] <= e.ts) scripts.pop();
    if (script.has(e.name)) scripts.push(stop);
    else {
      const { tdur } = e;
      const timed = tdur !== undefined && Number.isFinite(tdur) && tdur >= 0;
      if (timed) sawTimedLayout = true;
      if (e.ts < coveredUntil || !scripts.some(s => s >= stop)) continue;
      coveredUntil = stop;
      const overlap = Math.min(stop, end) - Math.max(e.ts, start);
      if (overlap <= 0) continue;
      if (!timed) return null;
      cpu += tdur * overlap / e.dur;
    }
  }
  return sawTimedLayout ? cpu / 1000 : null;
}

function keydowns(events: TraceEvent[]) {
  return events.filter(e => e.name === 'EventDispatch' && e.ph === 'X' &&
    e.args?.data?.type === 'keydown').sort(byTime);
}

export function dispatchTimes(events: TraceEvent[]) {
  const keys = keydowns(events);
  return keys.map(e => (e.ts - keys[0].ts) / 1000);
}

export const unavailableTrace = {
  drawFramesPerKey: null, rasterTasksPerKey: null, paintAreaPerKey: null,
  forcedLayoutMsPerKey: null, idleDrawFramesPerSecond: null,
};

export function analyzeTrace(events: TraceEvent[], keyCount: number) {
  const keys = keydowns(events);
  if (!Number.isSafeInteger(keyCount) || keyCount < 1 || keys.length !== keyCount) {
    throw new Error(`Expected ${keyCount} keydown events; found ${keys.length}`);
  }
  const { pid, tid, ts: start } = keys[0];
  if (pid == null || tid == null || keys.some(e => e.pid !== pid || e.tid !== tid || !Number.isFinite(e.ts))) {
    throw new Error('Keydown events do not identify a single renderer main thread');
  }
  const mark = (name: string) => {
    const matches = events.filter(e => e.pid === pid && e.tid === tid && e.name === name &&
      (e.ph === 'I' || e.ph === 'i') && e.cat?.split(',').includes('blink.user_timing'));
    if (matches.length !== 1 || !Number.isFinite(matches[0].ts)) throw new Error(`Expected one ${name} mark`);
    return matches[0].ts;
  };
  const idleStart = mark('render-idle-start'), idleEnd = mark('render-idle-end'), end = mark('render-end');
  if (!(idleStart < idleEnd && idleEnd <= start && keys[keyCount - 1].ts < end)) {
    throw new Error('Invalid idle, keydown or render-end ordering');
  }
  let draws = 0, raster = 0, idle = 0, sawDraw = false, sawRaster = false;
  // Chromium versions emit either an instant or the start of a duration.
  // Never count both representations of a frame.
  const drawPhase = ['I', 'i', 'X', 'B'].find(ph => events.some(e => e.pid === pid && e.name === 'DrawFrame' && e.ph === ph));
  const snapshots = [], slices = [];
  for (const e of events) {
    if (e.pid !== pid) continue;
    const active = e.ts >= start && e.ts < end;
    if (e.name === 'DrawFrame' && e.ph === drawPhase) {
      sawDraw = true;
      if (active) draws++;
      if (e.ts >= idleStart && e.ts < idleEnd) idle++;
    } else if (e.name === 'RasterTask' && e.ph === 'X') {
      sawRaster = true;
      if (active) raster++;
    } else if (e.name === 'LayerTreeHostImpl:snapshot' && e.args?.snapshot?.active_tree && e.ts < end) {
      snapshots.push(e);
    } else if (e.tid === tid && e.ph === 'X' && (script.has(e.name) || e.name === 'Layout') &&
        Number.isFinite(e.dur) && e.dur! >= 0) slices.push(e as TraceEvent & { dur: number });
  }
  const damage = visibleDamage(snapshots, start), forced = forcedLayout(slices, start, end);
  return {
    drawFramesPerKey: sawDraw ? draws / keyCount : null,
    rasterTasksPerKey: sawRaster ? raster / keyCount : null,
    paintAreaPerKey: damage === null ? null : damage / keyCount,
    forcedLayoutMsPerKey: forced === null ? null : forced / keyCount,
    idleDrawFramesPerSecond: sawDraw ? idle * 1e6 / (idleEnd - idleStart) : null,
  };
}
