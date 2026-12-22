// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { defaults, focusedKey, openScene, sceneKeyAt, scenes, type SceneDriver } from './render.ts';

afterEach(() => document.body.replaceChildren());

const focus = () => focusedKey({ selector: '.row', scene: 'live' });

function ring(key = 'ch:12', className = 'row') {
  const el = document.createElement('div');
  el.className = `focused ${className}`;
  el.dataset.key = key;
  document.body.append(el);
  return el;
}

it('reads the logical row key, including after a virtual row is recycled', () => {
  const el = ring();
  expect(focus()).toBe('ch:12');
  el.dataset.key = 'ch:33';
  expect(focus()).toBe('ch:33');
});

it('rejects missing, misplaced, unkeyed and competing rings', () => {
  expect(focus).toThrow();
  const other = ring('tab:0', 'tab');
  expect(focus).toThrow();
  ring();
  expect(focus).toThrow();
  other.remove();
  document.querySelector<HTMLElement>('.row')!.dataset.key = ' ';
  expect(focus).toThrow();
});

it('walks Live through a virtual window and back in the measured 60 keys', () => {
  let position = 0;
  let furthest = 0;
  for (let i = 0; i < 60; i++) {
    position += sceneKeyAt('live', i) === 'ArrowDown' ? 1 : -1;
    expect(position).toBeGreaterThanOrEqual(0);
    furthest = Math.max(position, furthest);
  }
  expect(furthest).toBe(30);
  expect(position).toBe(0);
});

it('opens both Guide columns and keeps the three native playback surfaces on the synthetic channel', async () => {
  const preparations: Record<string, string[]> = {};
  for (const name of scenes) {
    const steps: string[] = [];
    const driver: SceneDriver = {
      async wait() {},
      async press(...keys) { steps.push(...keys); },
      async clickTab(section) { steps.push(section); },
      async playback() { steps.push('playing'); },
      async hover() { steps.push('hover'); },
      async count() { return 1; },
    };
    const result = await openScene(driver, name, defaults.keys);
    expect(result.keys).toHaveLength(60);
    expect(new Set(result.keys)).toEqual(new Set(['ArrowUp', 'ArrowDown']));
    preparations[name] = steps;
  }
  const menu = ['Enter', 'playing', 'ArrowRight', 'hover', 'ArrowDown', 'ArrowUp'];
  expect(preparations).toEqual({
    live: Array(16).fill('ArrowDown'), groups: ['ArrowLeft'], settings: ['settings', 'ArrowDown'],
    sidebar: ['Enter', 'playing', 'ArrowLeft', 'hover', 'ArrowDown', 'ArrowUp'],
    guideChannels: ['epg', 'ArrowDown'], guidePrograms: ['epg', 'ArrowDown', 'ArrowRight'],
    menu, aspect: [...menu, 'Enter'],
  });
});
