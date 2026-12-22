import { describe, expect, it } from 'vitest';
import { analyzeTrace, dispatchTimes, type TraceEvent } from './trace.ts';

const event = (name: string, ts: number, extra: Partial<TraceEvent> = {}) => ({ pid: 1, tid: 2, ph: 'X', name, ts, ...extra });
const mark = (name: string, ts: number) => event(name, ts, { cat: 'blink.user_timing', ph: 'I' });
const key = (ts: number) => event('EventDispatch', ts, { dur: 100, args: { data: { type: 'keydown' } } });
const draw = (ts: number) => event('DrawFrame', ts, { tid: 3, ph: 'I' });
const base = [mark('render-idle-start', 0), mark('render-idle-end', 500000),
  key(600000), key(610000), mark('render-end', 620000), draw(600000)];
const snapshot = (ts: number, frame: number, picture: string, invalidation?: number[]) => event('LayerTreeHostImpl:snapshot', ts, {
  ph: 'I', tid: 3, args: { snapshot: { active_tree: { source_frame_number: frame, layers: [{
    layer_id: 7, pictures: [{ id_ref: picture }], visible_rect: [5, 5, 10, 10], invalidation,
  }] } } },
});

describe('render trace', () => {
  it('returns sorted keydown dispatch offsets in milliseconds, not inter-key intervals', () => {
    expect(dispatchTimes([key(610500), { ...key(500000), ph: 'I' }, key(602250),
      event('EventDispatch', 501000, { args: { data: { type: 'keyup' } } }), key(600000)]))
      .toEqual([0, 2.25, 10.5]);
    expect(dispatchTimes([])).toEqual([]);
  });

  it('uses the post-window probe as capability evidence without charging its work', () => {
    const layout = event('Layout', 620010, { dur: 20, tdur: 12 });
    const raster = event('RasterTask', 620100, { tid: 4, dur: 10 });
    const after = [...base, event('FunctionCall', 620000, { dur: 50 }), draw(620150)];
    expect(analyzeTrace([...after, layout, raster], 2)).toEqual({
      drawFramesPerKey: 0.5, idleDrawFramesPerSecond: 0, rasterTasksPerKey: 0,
      forcedLayoutMsPerKey: 0, paintAreaPerKey: null,
    });
    expect(analyzeTrace([...after, { ...layout, tdur: undefined }, { ...raster, pid: 3 }], 2))
      .toMatchObject({ forcedLayoutMsPerKey: null, rasterTasksPerKey: null });
  });

  it('separates half-open renderer windows even when trace events arrive out of order', () => {
    const result = analyzeTrace([...base, draw(0), draw(500000), draw(620000),
      { ...draw(600000), pid: 4 }, event('RasterTask', 610000, { tid: 5 }),
      event('RasterTask', 600000, { pid: 4 }), event('RasterTask', 620000)].reverse(), 2);
    expect(result).toEqual({ drawFramesPerKey: 0.5, rasterTasksPerKey: 0.5,
      idleDrawFramesPerSecond: 2, paintAreaPerKey: null, forcedLayoutMsPerKey: null });
  });

  it('counts one frame per duration start on older trace backends', () => {
    const events = [...base.slice(0, -1), { ...draw(600001), ph: 'B' }, { ...draw(600002), ph: 'E' }];
    expect(analyzeTrace(events, 2).drawFramesPerKey).toBe(0.5);
    expect(analyzeTrace([...events, draw(600001)], 2).drawFramesPerKey).toBe(0.5);
  });

  it('clips disjoint invalidations and ignores repeated frames and unchanged pictures', () => {
    const damage = [4, 4, 3, 5, 10, 12, 20, 10, 22, 32, 7, 9];
    expect(analyzeTrace([...base, snapshot(10, 1, 'a', damage), snapshot(600001, 2, 'b', damage),
      snapshot(601000, 2, 'c', damage), snapshot(603000, 3, 'b', damage),
      snapshot(604000, 4, 'c', damage), snapshot(620000, 5, 'd', damage)], 2).paintAreaPerKey)
      .toBe(2 * 4 + 5 * 3);
    expect(analyzeTrace([...base, snapshot(601000, 1, 'a', damage)], 2).paintAreaPerKey).toBeNull();
    expect(analyzeTrace([...base, snapshot(10, 1, 'a'), snapshot(601000, 2, 'b')], 2).paintAreaPerKey)
      .toBeNull();
  });

  it('charges only script-nested Layout CPU, clipped to the window and counted once', () => {
    const layout = (ts: number, dur: number, tdur?: number) => event('Layout', ts, { dur, tdur });
    const result = analyzeTrace([...base, layout(600010, 20, 16), layout(600011, 4, 3),
      layout(601000, 100, 50), event('UpdateLayoutTree', 600040, { dur: 20, tdur: 18 }),
      event('FunctionCall', 619000, { dur: 3000 }), layout(619500, 1000, 600),
      { ...layout(600044, 10, 10), tid: 4 }], 2);
    expect(result.forcedLayoutMsPerKey).toBe((16 + 300) / 2000);
    expect(analyzeTrace([...base, layout(600010, 20)], 2).forcedLayoutMsPerKey).toBeNull();
    expect(analyzeTrace([...base, layout(601000, 100, 50)], 2).forcedLayoutMsPerKey).toBe(0);
    expect(analyzeTrace(base, 2).rasterTasksPerKey).toBeNull();
  });

  it('rejects missing evidence and inconsistent timing rather than reporting a silent zero', () => {
    expect(() => analyzeTrace(base, 1)).toThrow(/keydown/);
    expect(() => analyzeTrace([...base, { ...key(615000), tid: 9 }], 3)).toThrow(/thread/);
    expect(analyzeTrace(base.slice(0, -1), 2)).toMatchObject({ drawFramesPerKey: null, idleDrawFramesPerSecond: null });
    expect(() => analyzeTrace([...base, base[0]], 2)).toThrow(/render-idle-start/);
    expect(() => analyzeTrace([{ ...base[0], cat: 'other' }, ...base.slice(1)], 2)).toThrow(/render-idle-start/);
    expect(() => analyzeTrace([base[0], mark('render-idle-end', 600001), ...base.slice(2)], 2)).toThrow(/ordering/);
  });
});
