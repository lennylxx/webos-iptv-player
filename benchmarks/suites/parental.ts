import { pageProbe, pageTools } from '../probes/page-tools.ts';
import type { ParentalBenchmarkOptions } from '../shared/types.ts';
import type { BrowserDriver } from '../driver/cdp.ts';

export async function measureParental(
  io: Pick<BrowserDriver, 'call' | 'evaluate'> & { reload(): Promise<void> },
  { keySamples, parentalSource }: ParentalBenchmarkOptions,
) {
  const pin = '1234';
  try {
    await io.reload();
    await io.call(openParentalControls, { pin });
    return await io.call(runParentalBenchmark, { keySamples, parentalSource });
  } finally {
    await io.evaluate(clearParentalConfig);
    await io.reload();
  }
}


// Expects the Parental Controls manager open on the Live source. VOD category
// index 6 is the fixture's category 13, which holds every movie.
export const runParentalBenchmark = pageProbe(pageTools, async function runParentalBenchmark(
  { round, measureKeys, frame, key, waitUntil: waitForFrame }, options: ParentalBenchmarkOptions) {
  const root = document.querySelector('#view-parental-controls');
  if (!root) throw new Error('Parental Controls view is missing');
  const count = (selector: string) => root.querySelectorAll(selector).length;
  // A column shows its header note only once its rows have loaded.
  const loaded = (kind: string) => !!root.querySelector(`.parental-column-${kind} .parental-column-note`);
  const waitUntil = (ready: () => boolean, name: string) => waitForFrame(ready, name, 120_000);
  const settled = () => loaded('group') && loaded('item');
  const click = (selector: string) => {
    const target = root.querySelector<HTMLElement>(selector);
    if (!target) throw new Error(`Missing ${selector}`);
    target.click();
  };
  const navigate = (samples: number) => measureKeys('ArrowDown', 40, samples);
  const timed = async (action: () => void, ready: () => boolean, name: string) => {
    const started = performance.now();
    action();
    const handlerMs = performance.now() - started;
    await waitUntil(ready, name);
    await frame();
    return { handlerMs: round(handlerMs), readyMs: round(performance.now() - started) };
  };
  const toggle = async (restore = true) => {
    const focused = root.querySelector('[data-parental-item].focused');
    if (!focused) throw new Error('No focused parental item');
    const started = performance.now();
    key('Enter', 13);
    const handlerMs = performance.now() - started;
    await frame();
    const frameMs = performance.now() - started;
    // Restore the rule so later suites run without locks.
    if (restore) {
      key('Enter', 13);
      await frame();
    }
    return { handlerMs: round(handlerMs), frameMs: round(frameMs) };
  };
  const mounted = () => ({
    groups: count('[data-parental-group]'),
    items: count('[data-parental-item]'),
    groupExtent: parseFloat(
      root.querySelector<HTMLElement>('[data-parental-list="group"] .parental-spacer')?.style.height || '0',
    ),
    itemExtent: parseFloat(
      root.querySelector<HTMLElement>('[data-parental-list="item"] .parental-spacer')?.style.height || '0',
    ),
  });
  const samples = options.keySamples;

  await waitUntil(settled, 'Live groups');
  let live;
  if (options.parentalSource !== 'vod') {
    const groupSelect = await timed(
      () => click('[data-parental-group="5"]'),
      () => loaded('item') && count('[data-parental-item]') > 0,
      'Live group items',
    );
    const liveRendered = mounted();
    key('ArrowRight', 39);
    await frame();
    // Keep one item locked so the group stays Partly locked while navigating.
    const focusedItem = () => root.querySelector<HTMLElement>('[data-parental-item].focused')?.dataset.parentalItem;
    const lockedItem = focusedItem();
    const liveToggle = await toggle(false);
    const liveNavigation = await navigate(samples);
    for (let index = 0; index < samples; index++) {
      key('ArrowUp', 38);
      await frame();
    }
    if (focusedItem() !== lockedItem) {
      throw new Error(`Expected Live item ${String(lockedItem)} focused`);
    }
    key('Enter', 13);
    await frame();
    if (root.querySelector('.parental-exception')) throw new Error('Live item lock was not restored');
    key('ArrowLeft', 37);
    await frame();
    live = {
      groupSelect, rendered: liveRendered, toggle: liveToggle, navigation: liveNavigation,
      groupNavigation: await navigate(samples),
    };
    await waitUntil(settled, 'Live items after navigation');
    if (options.parentalSource === 'live') return { live };
  }

  const open = await timed(
    () => click('[data-key="parental-kind:vod"]'),
    () => loaded('group'),
    'VOD categories',
  );
  await waitUntil(() => loaded('item'), 'VOD first category');
  const itemsSelect = await timed(
    () => click('[data-parental-group="6"]'),
    () => loaded('item') && count('[data-parental-item]') > 0,
    'VOD category items',
  );
  const rendered = mounted();
  key('ArrowRight', 39);
  await frame();
  const navigation = await navigate(samples);
  const vodToggle = await toggle();
  key('ArrowLeft', 37);
  await frame();
  const vod = { open, itemsSelect, rendered, navigation, toggle: vodToggle, groupNavigation: await navigate(samples) };
  // Leave only after the debounced load for the last category settles.
  await waitUntil(() => loaded('item'), 'VOD items after navigation');
  return { live, vod };
});

export function assertParentalBenchmark(report: Awaited<ReturnType<typeof runParentalBenchmark>>, scale: number,
  source?: ParentalBenchmarkOptions['parentalSource']) {
  const bounded = (name: string, value: number) => {
    if (!(value > 0 && value < 60)) {
      throw new Error(`Parental ${name} mounted ${String(value)} rows; expected 1-59`);
    }
  };
  if (source !== 'vod') {
    if (!report.live) throw new Error('Missing parental Live measurements');
    bounded('Live groups', report.live.rendered.groups);
    bounded('Live items', report.live.rendered.items);
  }
  if (source === 'live') return;
  if (!report.vod) throw new Error('Missing parental VOD measurements');
  bounded('VOD categories', report.vod.rendered.groups);
  bounded('VOD items', report.vod.rendered.items);
  if (report.vod.rendered.itemExtent !== scale * 64) {
    throw new Error(`Expected a ${String(scale * 64)}px VOD item extent, received ${String(report.vod.rendered.itemExtent)}`);
  }
  if (report.vod.rendered.groupExtent !== scale * 64) {
    throw new Error(`Expected a ${String(scale * 64)}px VOD category extent, received ${String(report.vod.rendered.groupExtent)}`);
  }
}

// The TV keeps its own Parental Controls record (PIN and locks) in the app's
// IndexedDB; the runner takes it out for the run and puts it back afterwards.
// Drops the throwaway Parental Controls record the benchmark created; the
// device's own record comes back with the fixture backup.
export async function clearParentalConfig() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('parental-control', 'readwrite');
      tx.objectStore('parental-control').delete('config');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const openParentalControls = pageProbe(pageTools, async function openParentalControls(
  { waitUntil, clickCenter }, { pin }: { pin: string }) {
  const visible = (element: Element | null) => !!element && element.getClientRects().length > 0;
  const required = (selector: string) => {
    const element = document.querySelector(selector);
    if (!element) throw new Error(`Missing ${selector}`);
    return element;
  };
  const manage = '#manage-parental-controls';
  const fieldSelector = '.parental-pin-prompt .parental-pin-input';
  const view = '#view-parental-controls';
  const input = () => document.querySelector<HTMLInputElement>(fieldSelector);
  const enter = () => {
    const field = input();
    if (!field) throw new Error('Missing PIN field');
    field.value = pin;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  };
  clickCenter(required('.tab-bar-item[data-section="settings"]'));
  await waitUntil(() => visible(document.querySelector(manage)), 'Settings');
  clickCenter(required(manage));
  await waitUntil(() => visible(input()), 'PIN prompt');
  enter();
  // The prompt clears the field when it asks to confirm the PIN.
  await waitUntil(() => visible(input()) && input()?.value === '', 'PIN confirmation');
  enter();
  await waitUntil(() => visible(document.querySelector(view)), 'Parental Controls');
});
