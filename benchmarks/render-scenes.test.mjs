// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { focusedKey, sceneKeyAt } from './render-scenes.mjs';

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
  document.querySelector('.row').dataset.key = ' ';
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
