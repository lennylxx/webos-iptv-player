import { channelPlaylist, guide } from '../../e2e/fixtures/live.ts';
import { positiveIntegerEnv } from '../shared/helpers.ts';

const surfaces: Record<string, [string, number]> = {
  live: ['#view-channels .channel-item', 30],
  groups: ['#view-channels .group-item', 3],
  settings: ['.settings-nav-item', 4],
  sidebar: ['.sidebar-ch-item', 20],
  guideChannels: ['.epg-channel-item', 10],
  guidePrograms: ['.epg-programme-item', 3],
  menu: ['#player-menu.visible .menu-item:not([data-aspect-ratio])', 3],
  aspect: ['#player-menu.visible .menu-item[data-aspect-ratio]', 3],
};

export const scenes = Object.keys(surfaces);
export const defaults = { rounds: 5, keys: 60 };
export const timing = { intervalMs: 150, idleMs: 1000, tailMs: 1000, settleMs: 2700 };
export const viewport = { width: 1920, height: 1080 };
const start = Date.UTC(2025, 0, 15, 15);
export const renderNow = start + 2 * 3600000;

export function renderPlan() {
  const rounds = positiveIntegerEnv('RENDER_ROUNDS', defaults.rounds);
  const keys = positiveIntegerEnv('RENDER_KEYS', defaults.keys);
  if (keys > defaults.keys) throw Error(`RENDER_KEYS must not exceed ${defaults.keys}`);
  const selected = process.env.RENDER_SCENES?.split(',') ?? scenes;
  if (new Set(selected).size !== selected.length || selected.some(s => !scenes.includes(s))) {
    throw Error(`Select unique scenes from ${scenes.join(',')}`);
  }
  return { rounds, keys, selected };
}

export function renderAssets(origin: string) {
  const count = 156;
  const playlist = channelPlaylist(count, { group: i => `Group ${1 + i % 8}` })
    .replace(/http:\/\/host\/(\d+)\.m3u8/g, `${origin}/$1.wav`);
  const xml = guide(count, { start });
  // Native playback without a stream, video decode, or error recovery.
  const rate = 16000, size = rate * 2 * 180;
  const audio = Buffer.alloc(44 + size);
  audio.write('RIFF'); audio.writeUInt32LE(36 + size, 4);
  audio.write('WAVEfmt ', 8); audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(rate, 24); audio.writeUInt32LE(rate * 2, 28);
  audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34);
  audio.write('data', 36); audio.writeUInt32LE(size, 40);
  return { playlist, xml, audio };
}

// Leave performance.now(), marks and timers untouched.
export function fixRenderClock(fixed: number) {
  window.Date = new Proxy(Date, {
    construct: (target, args) => Reflect.construct(target, args.length ? args : [fixed]),
    apply: target => new target(fixed).toString(),
    get: (target, key) => key === 'now' ? () => fixed : target[key as keyof DateConstructor],
  });
}

export function sceneKeyAt(scene: string, i: number) {
  const [, stride] = surfaces[scene];
  return i % (stride * 2) < stride ? 'ArrowDown' : 'ArrowUp';
}

export function focusedKey({ selector, scene }: { selector: string; scene: string }) {
  const rings = document.querySelectorAll<HTMLElement>('.focused');
  const row = rings[0];
  if (rings.length !== 1 || !row.matches(selector) || !row.dataset.key?.trim()) {
    throw new Error(`${scene}: expected one focused row with a logical key`);
  }
  return row.dataset.key;
}

export type RenderKey = 'ArrowLeft' | 'ArrowDown' | 'ArrowUp' | 'ArrowRight' | 'Enter';
export interface SceneDriver {
  press(...keys: RenderKey[]): Promise<void>;
  wait(selector: string, text?: string): Promise<void>;
  playback(): Promise<void>;
  clickTab(section: string): Promise<void>;
  hover(selector: string): Promise<void>;
  count(selector: string): Promise<number>;
}

export async function openScene(driver: SceneDriver, scene: string, count: number) {
  if (!scenes.includes(scene)) throw new Error(`Unknown render scene: ${scene}`);
  await driver.wait('#view-channels .channel-item.focused .channel-now', 'Show 1-4');
  if (scene === 'live') {
    // Start inside the virtual window so the first sweep mounts new rows.
    await driver.press(...Array<RenderKey>(16).fill('ArrowDown'));
    await driver.wait('.channel-item.focused[data-key="ch:16"]');
  } else if (scene === 'groups') {
    await driver.press('ArrowLeft');
  } else if (['settings', 'guideChannels', 'guidePrograms'].includes(scene)) {
    await driver.clickTab(scene === 'settings' ? 'settings' : 'epg');
    await driver.press('ArrowDown');
    if (scene === 'guidePrograms') await driver.press('ArrowRight');
  } else if (['sidebar', 'menu', 'aspect'].includes(scene)) {
    await driver.press('Enter');
    await driver.playback();
    await driver.wait('#player-osd.hidden');
    await driver.press(scene === 'sidebar' ? 'ArrowLeft' : 'ArrowRight');
    // Hold the overlay open during the idle window without hovering a row.
    await driver.hover(scene === 'sidebar' ? '.player-sidebar.visible .sidebar-channel-title' : '#player-menu.visible .menu-header');
    await driver.press('ArrowDown', 'ArrowUp');
    if (scene === 'aspect') {
      const action = '#player-menu.visible [data-menu-action="__aspect_open__"].focused';
      const limit = await driver.count('#player-menu.visible .menu-item');
      for (let i = 0; i < limit && !await driver.count(action); i++) await driver.press('ArrowDown');
      await driver.wait(action);
      await driver.press('Enter');
    }
  }
  const [selector] = surfaces[scene];
  await driver.wait(`${selector}.focused`);
  return { selector, scene, keys: Array.from({ length: count }, (_, i) => sceneKeyAt(scene, i)) };
}

export type RenderScene = Awaited<ReturnType<typeof openScene>>;
