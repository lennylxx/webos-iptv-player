import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { focusedKey, openScene, timing, type RenderScene, type SceneDriver } from '../fixtures/render.ts';
import type { Send } from './cdp.ts';

export function renderFixtureHash() {
  const digest = createHash('sha256');
  for (const path of ['../fixtures/render.ts', '../../e2e/fixtures/live.ts', './trace-render.ts']) {
    digest.update(readFileSync(new URL(path, import.meta.url)));
  }
  return digest.digest('hex');
}

interface Hit {
  times: number[];
  end: number;
  path: string[];
}

declare global {
  interface Window {
    __renderFinish?: () => Promise<Hit>;
  }
}

// Capture before application dispatch so even slow keys are charged to the window.
export function armRender(scene: RenderScene, tail: number, focus: typeof focusedKey) {
  const times: number[] = [], path: string[] = [];
  let invalid = false;
  let end: Promise<number> | undefined;
  const read = () => {
    const key = focus(scene);
    if (path[path.length - 1] === key) throw Error('Focus did not move');
    path.push(key);
  };
  const listener = (event: KeyboardEvent) => {
    try {
      if (invalid || times.length >= scene.keys.length || !event.isTrusted ||
          event.keyCode !== (scene.keys[times.length] === 'ArrowDown' ? 40 : 38)) {
        throw Error('Unexpected key');
      }
      times.push(performance.timeOrigin + performance.now());
      read();
      if (times.length === scene.keys.length) {
        // A remote input command may return after the tail has already elapsed.
        end = new Promise(resolve => setTimeout(() => {
          performance.mark('render-end');
          resolve(performance.timeOrigin + performance.now());
        }, tail));
      }
    } catch {
      invalid = true;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  window.addEventListener('keydown', listener, true);
  window.__renderFinish = async () => {
    try {
      if (!end || invalid) throw Error('Invalid key burst');
      const stop = await end;
      if (invalid || times.length !== scene.keys.length) throw Error('Unexpected key during tail');
      read();
      return { times, end: stop, path };
    } finally {
      window.removeEventListener('keydown', listener, true);
      delete window.__renderFinish;
    }
  };
}

export async function traceProbe() {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;top:0;left:0;width:64px;height:64px;background:red;z-index:2147483647';
  document.body.appendChild(probe);
  void probe.offsetWidth;
  for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
  probe.remove();
}

export function renderDriver(send: Send, origin: string, press: SceneDriver['press']) {
  async function evaluate<T>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw Error('Render page probe failed');
    return result.value;
  }
  async function until(expression: string) {
    for (const end = Date.now() + 30000; Date.now() < end; await sleep(100)) {
      if (await evaluate<boolean>(expression)) return;
    }
    throw Error('Timed out waiting for render fixture');
  }
  const element = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
  const wait = (selector: string, text?: string) => until(text
    ? `${element(selector)}?.textContent.includes(${JSON.stringify(text)})`
    : `!!${element(selector)}?.getClientRects().length`);
  const hover = async (selector: string) => {
    await wait(selector);
    const point = await evaluate<{ x: number; y: number }>(`(() => {
      const r = ${element(selector)}.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    return point;
  };
  const driver: SceneDriver = {
    press,
    wait: (selector, text) => selector.endsWith('.hidden') ? until(`!!${element(selector)}`) : wait(selector, text),
    playback: () => until(`(() => {
      const video = document.querySelector('#video-player');
      return video && video.currentSrc === ${JSON.stringify(`${origin}/1.wav`)}
        && !video.paused && video.readyState >= 3 && video.currentTime > 0;
    })()`),
    async clickTab(section) {
      const point = await hover(`.tab-bar-item[data-section="${section}"]`);
      for (const type of ['mousePressed', 'mouseReleased'] as const) {
        await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
      }
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
    },
    hover: async selector => { await hover(selector); },
    count: selector => evaluate<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`),
  };
  return {
    open: (scene: string, keys: number) => openScene(driver, scene, keys),
    async arm(scene: RenderScene) {
      await sleep(timing.settleMs);
      await evaluate(`(${armRender})(${JSON.stringify(scene)},${timing.tailMs},${focusedKey}); performance.mark('render-idle-start')`);
      await sleep(timing.idleMs);
      await evaluate(`performance.mark('render-idle-end')`);
    },
    async finish() {
      const { times, end, path } = await evaluate<Hit>('window.__renderFinish()');
      return { times, end, path: createHash('sha256').update(JSON.stringify(path)).digest('hex'),
        dispatches: times.map(t => t - times[0]) };
    },
    probe: () => evaluate(`(${traceProbe})()`),
  };
}
