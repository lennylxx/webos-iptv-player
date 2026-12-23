import { modes, withLogoFixture, workload, type LogoMode, type LogoNetwork } from '../fixtures/logos.ts';
import { pageProbe, pageTools } from '../probes/page-tools.ts';

export function logoPng() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  for (let i = 0; i < 32; i++) {
    ctx.fillStyle = `hsl(${i * 11} 60% 55%)`;
    ctx.beginPath();
    ctx.arc(128, 128, 128 - i * 4, 0, Math.PI * 2);
    ctx.fill();
  }
  return canvas.toDataURL().split(',')[1];
}

export const measureLogoScroll = pageProbe(pageTools, async function measureLogoScroll(
  { frame, key, waitFor, waitUntil, sleep, settle, distribution, round },
  { scene, mode, keys, origin }: { scene: string; mode: LogoMode; keys: number; origin: string },
) {
  const live = scene === 'live';
  const sidebar = scene === 'sidebar';
  const timeline = scene === 'timeline';
  const viewport = live ? '.channel-main' : sidebar ? '.sidebar-channel-list' : timeline ? '.tl-viewport' : '#epg-channels';
  const focus = timeline ? '.tl-name.is-focused' : live ? '.channel-item.focused'
    : sidebar ? '.sidebar-ch-item.focused' : '.epg-channel-item.selected';
  const position = () => {
    const row = document.querySelector<HTMLElement>(focus);
    return timeline ? Number(row?.textContent?.split(' ')[1])
      : Number(row?.dataset.listPosition ?? row?.dataset.sidebarPos ?? row?.dataset.channelPos);
  };
  await waitUntil(() => !!document.querySelector('.channel-item')?.textContent?.includes('Program 0'), 'guide load');
  if (sidebar) {
    key('Enter', 13);
    await waitFor('#view-player:not(.hidden)');
    if (document.querySelector('#player-osd.osd-playback:not(.hidden)')) key('Backspace', 461);
    key('ArrowLeft', 37);
  } else if (!live) key('', 403);
  const list = await waitFor(viewport);
  const visible = () => {
    const bounds = list.getBoundingClientRect();
    return Array.from(list.querySelectorAll<HTMLElement>('.channel-logo-wrap')).filter(slot => {
      const box = slot.getBoundingClientRect();
      return box.top < bounds.bottom && box.bottom > bounds.top && getComputedStyle(slot).visibility !== 'hidden';
    });
  };
  const ready = () => {
    const slots = visible();
    return slots.length > 0 && slots.every(slot => {
      const img = slot.querySelector('img');
      return mode === 'png' ? img?.complete && img.naturalWidth > 0 && img.src === slot.dataset.logoSrc : !img;
    });
  };
  await sleep(600);
  await waitUntil(ready, 'initial logos');
  if (position() !== 0) throw new Error(`Unexpected ${scene} start: ${position()}`);
  if (!(await fetch(origin + '/start')).ok) throw new Error('Could not reset logo counters');
  const frames: number[] = [];
  const handlers: number[] = [];
  await frame();
  let previous = performance.now();
  for (let i = 0; i < keys; i++) {
    await sleep(0);
    const start = performance.now();
    key('ArrowDown', 40);
    handlers.push(performance.now() - start);
    await frame();
    const now = performance.now();
    frames.push(now - previous);
    previous = now;
  }
  await settle();
  const settledPosition = position();
  try {
    await waitUntil(() => position() === keys && ready(), 'final channel and logos');
  } catch (error) {
    const slots = visible();
    const loaded = slots.filter(slot => slot.querySelector('img')?.naturalWidth).length;
    throw new Error(`${String(error)}: ${scene}/${mode}, settled=${settledPosition}, row=${position()}/${keys}, loaded=${loaded}/${slots.length}`);
  }
  const fillMs = round(performance.now() - previous);
  // Count requests that were still queued when the last key landed, including 404s.
  await sleep(500);
  if (!ready() || position() !== keys) throw new Error(`Unstable final ${scene} viewport`);
  return {
    frameMs: distribution(frames), handlerMs: distribution(handlers), slowFrames: frames.filter(ms => ms > 25).length,
    fillMs,
    frames, handlers,
  };
});

export async function runLogos(browser: string, png: Buffer, scenes: readonly string[],
  measure: (origin: string, scene: string, mode: LogoMode, keys: number) => ReturnType<typeof measureLogoScroll>,
  network?: LogoNetwork) {
  const samples: Array<Awaited<ReturnType<typeof measureLogoScroll>> & {
    scene: string; mode: LogoMode; round: number; requests: number; unique: number;
  }> = [];
  for (let round = 0; round < workload.rounds; round++) {
    for (let i = 0; i < modes.length; i++) {
      const mode = modes[(i + round) % modes.length];
      for (const scene of scenes) {
        console.log(`Logos round ${round + 1}/${workload.rounds}: ${scene}/${mode}`);
        const sample = await withLogoFixture(mode, png, origin => measure(origin, scene, mode, workload.keys), network);
        samples.push({ scene, mode, round, ...sample });
      }
    }
  }
  const { distribution } = pageTools();
  const summary = scenes.flatMap(scene => modes.map(mode => {
    const runs = samples.filter(s => s.scene === scene && s.mode === mode);
    return {
      scene, mode, frameP95: distribution(runs.flatMap(s => s.frames)).p95,
      handlerP95: distribution(runs.flatMap(s => s.handlers)).p95,
      slowFrames: runs.reduce((sum, s) => sum + s.slowFrames, 0),
      requests: distribution(runs.map(s => s.requests)).p50, fillMs: distribution(runs.map(s => s.fillMs)).p50,
    };
  }));
  console.table(summary);
  const results = Object.fromEntries(scenes.map(scene => [scene, Object.fromEntries(
    summary.filter(row => row.scene === scene).map(({ mode, scene: _scene, ...metrics }) => [mode, metrics]),
  )]));
  return { browser, logos: { ...workload, browser, pngBytes: png.length }, suites: { logos: results }, samples };
}
