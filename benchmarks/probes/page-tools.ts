// Playwright uses String(fn) and the TV uses fn.toString(). Include both
// functions in that source so the page never needs a module or a global shim.
export function pageProbe<T, A extends unknown[], R>(
  tools: () => T,
  run: (tools: T, ...args: A) => R,
): (...args: A) => R {
  const probe = (...args: A) => run(tools(), ...args);
  Object.defineProperty(probe, 'name', { value: run.name });
  probe.toString = () => `(...args) => (${run.toString()})((${tools.toString()})(), ...args)`;
  return probe;
}

export function pageTools() {
  const round = (value: number) => Math.round(value * 10) / 10;
  const distribution = (values: number[]) => {
    const sorted = values.slice().sort((a, b) => a - b);
    const sum = values.reduce((total, value) => total + value, 0);
    return {
      p50: round(sorted[Math.floor(sorted.length * 0.5)] || 0),
      p95: round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || 0),
      max: round(sorted[sorted.length - 1] || 0),
      mean: round(sum / Math.max(1, values.length)),
    };
  };
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
  const settle = () => new Promise<number>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const waitFor = async (selector: string, timeout = 30_000) => {
    const started = performance.now();
    while (performance.now() - started < timeout) {
      const element = document.querySelector<HTMLElement>(selector);
      if (element && !element.classList.contains('hidden')) return element;
      await sleep(25);
    }
    throw new Error(`Timed out waiting for ${selector}`);
  };
  const waitUntil = async (ready: () => boolean, name: string, timeout = 30_000) => {
    const started = performance.now();
    while (!ready()) {
      if (performance.now() - started > timeout) throw new Error(`Timed out waiting for ${name}`);
      await frame();
    }
  };
  const key = (name: string, code: number) => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: name, keyCode: code, bubbles: true }));
  };
  const clickCenter = (target: Element) => {
    const rect = target.getBoundingClientRect();
    target.dispatchEvent(new MouseEvent('click', {
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      bubbles: true,
    }));
  };
  const click = (selector: string) => {
    const target = document.querySelector(selector);
    if (!target) throw new Error(`Missing ${selector}`);
    clickCenter(target);
  };
  // Stamp the sample inside the frame callback, before any promise continuations.
  const recordFrame = (values: number[], started: number) =>
    new Promise<void>((resolve) => requestAnimationFrame(() => {
      values.push(performance.now() - started);
      resolve();
    }));
  const longTaskWindow = (tasks: Pick<PerformanceEntry, 'startTime' | 'duration'>[] | null, from: number, to: number) => {
    if (!tasks) return { maxLongTaskMs: null, openingLongTasks: null };
    const overlapping = tasks.filter(t => t.startTime < to && t.startTime + t.duration > from);
    return {
      // Keep the historical whole-task gate, even when the preceding view started the task.
      maxLongTaskMs: round(overlapping.reduce((max, t) => Math.max(max, t.duration), 0)),
      openingLongTasks: overlapping.map(({ startTime, duration }) => ({
        startOffsetMs: round(startTime - from),
        durationMs: round(duration),
        overlapMs: round(Math.min(to, startTime + duration) - Math.max(from, startTime)),
      })),
    };
  };
  const keyDistribution = (handler: number[], frames: number[]) => ({
    ...distribution(handler),
    frame: distribution(frames),
    framesOver50Ms: frames.filter(value => value > 50).length,
  });
  const measureKeys = async (name: string, code: number, samples: number) => {
    const handlerValues = [];
    const frameValues: number[] = [];
    for (let index = 0; index < samples; index++) {
      await sleep(0);
      const started = performance.now();
      key(name, code);
      handlerValues.push(performance.now() - started);
      await recordFrame(frameValues, started);
    }
    return keyDistribution(handlerValues, frameValues);
  };
  return {
    round, distribution, sleep, frame, settle, waitFor, waitUntil, key, clickCenter, click,
    recordFrame, keyDistribution, measureKeys, longTaskWindow,
  };
}
