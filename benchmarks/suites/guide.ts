import { pageProbe, pageTools } from '../probes/page-tools.ts';
import type { GuideTimelineBenchmark } from '../shared/types.ts';
import type { BrowserDriver } from '../driver/cdp.ts';
import { waitForStartupSettled } from './startup.ts';

export const waitForTimelineGuide = pageProbe(pageTools, async function waitForTimelineGuide({ waitUntil }) {
  const selector = '#view-channels .channel-item[data-channel-index="2"] .channel-now';
  await waitUntil(() => !!document.querySelector(selector)?.getClientRects().length, 'Timeline guide', 120_000);
});

export async function measureTimeline(
  io: Pick<BrowserDriver, 'call' | 'evaluate'> & { reload(): Promise<void> },
  { epgUrl, playlistKey, backupKey, keySamples, scale }: { epgUrl: string; playlistKey: string; backupKey: string; keySamples: number; scale: number },
) {
  const guide = await io.call(installGuideTimelineFixture, { epgUrl, playlistKey, backupKey });
  try {
    await io.reload();
    await io.evaluate(waitForTimelineGuide);
    await io.call(waitForStartupSettled, {});
    const timeline = await io.call(runGuideTimelineBenchmark, { keySamples });
    assertGuideTimelineBenchmark(timeline, scale);
    return { ...timeline, programmesInGuide: guide.programmes };
  } finally {
    await io.call(restoreGuideTimelineFixture, guide.original);
  }
}


// The Timeline needs programmes around the present on every row, which the
// main guide lacks: it times only one channel's day and a channel's three
// dates. This swaps in a timeline-shaped guide for the same 50,000 channels,
// matched by id or name: programmes from two hours before the present half
// hour to six after on every channel, lasting 30, 60, 90, or 120 minutes,
// and on the first rows 30-minute programmes from 18 hours before to 22
// after, so the window pages through filled rows.
export async function installGuideTimelineFixture(options: { epgUrl: string; playlistKey: string; backupKey: string }) {
  const { playlistKey } = options;
  const api = window.__IPTV_BENCHMARK__;
  if (!api) throw new Error('Missing playlist fixture helpers');
  const halfHour = 30 * 60_000;
  const present = Math.floor(Date.now() / halfHour) * halfHour;
  const pagingRows = 32;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const requestValue = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const readTx = db.transaction(['playlist-cache', 'epg-cache'], 'readonly');
  const playlistStore = readTx.objectStore('playlist-cache');
  const [playlist, original] = await Promise.all([
    api.readPlaylist(playlistStore, playlistKey),
    requestValue(readTx.objectStore('epg-cache').get(options.epgUrl)),
  ]);
  if (!playlist || !original) {
    db.close();
    throw new Error('The Timeline guide needs the channel and guide fixtures');
  }
  const { channels } = playlist;
  // Pack as we go so the TV never holds all the expanded rows beside the strings.
  const guideChannels: string[] = [];
  const guideProgrammes: string[] = [];
  let names: (string | null)[] = [];
  let entries: (string | (string | number)[])[] = [];
  let blockCount = 0;
  let programmes = 0;
  channels.forEach((channel, index) => {
    const id = channel.id || `tl-${String(index)}`;
    names.push(id, channel.name, '', null);
    if (names.length === 500 * 4) {
      guideChannels.push(JSON.stringify(names));
      names = [];
    }
    const paging = index < pagingRows;
    const length = paging ? halfHour : halfHour * (1 + (index % 4));
    const from = paging ? present - 36 * halfHour : present - 4 * halfHour;
    const to = paging ? present + 44 * halfHour : present + 12 * halfHour;
    const flat = [];
    for (let start = from, slot = 0; start < to; start += length, slot++) {
      flat.push(
        start,
        start + length,
        `Show ${String(index)}-${String(slot)}`,
        `Synthetic episode ${String(slot)}`,
        '',
        '',
      );
      programmes++;
    }
    entries.push(id, flat);
    blockCount += flat.length / 6;
    if (blockCount >= 500) {
      guideProgrammes.push(JSON.stringify(entries));
      entries = [];
      blockCount = 0;
    }
  });
  if (names.length) guideChannels.push(JSON.stringify(names));
  if (entries.length) guideProgrammes.push(JSON.stringify(entries));
  const timestamp = Date.now();
  // Keep the fixture's previous guide on-device instead of sending it over CDP twice.
  const tx = db.transaction(['epg-cache', 'user-meta'], 'readwrite');
  tx.objectStore('user-meta').add({ key: [options.backupKey, 'timeline'], original });
  tx.objectStore('epg-cache').put({
    ...original,
    timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    lastAccessedAt: timestamp,
    data: {
      format: original.data.format,
      meta: original.data.meta,
      channels: guideChannels,
      programmes: guideProgrammes,
    },
  });
  db.close();
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  localStorage.setItem('iptv_guide_layout', JSON.stringify('timeline'));
  return { original: { backupKey: options.backupKey, epgUrl: options.epgUrl }, channels: channels.length, programmes };
}

export async function restoreGuideTimelineFixture({ backupKey, epgUrl }: { backupKey: string; epgUrl: string }) {
  localStorage.removeItem('iptv_guide_layout');
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const tx = db.transaction(['epg-cache', 'user-meta'], 'readwrite');
  db.close();
  await new Promise<void>((resolve, reject) => {
    const store = tx.objectStore('user-meta');
    const key = [backupKey, 'timeline'];
    const request = store.get(key);
    request.onsuccess = () => {
      const original = request.result?.original;
      if (original?.url !== epgUrl) {
        tx.abort();
        reject(new Error('Missing original Timeline guide'));
        return;
      }
      tx.objectStore('epg-cache').put(original);
      store.delete(key);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

// Expects Live shown over installGuideTimelineFixture. Every sample checks
// that its key did what it is filed under: a row move, a scroll of the rows,
// a programme move within the page, a page turn, a page of rows, or a return
// to the present page.
export const runGuideTimelineBenchmark = pageProbe(pageTools, async function runGuideTimelineBenchmark(
  { round, keyDistribution, recordFrame, waitFor, key, frame, sleep }, options: { keySamples: number }) {
  const KEYS = {
    down: ['ArrowDown', 40],
    up: ['ArrowUp', 38],
    left: ['ArrowLeft', 37],
    right: ['ArrowRight', 39],
    channelDown: ['PageDown', 34],
    channelUp: ['PageUp', 33],
    red: ['', 403],
  } satisfies Record<string, [string, number]>;
  type Move = keyof typeof KEYS;
  const press = async (move: Move) => {
    key(...KEYS[move]);
    await frame();
  };
  const state = () => {
    const ring = document.querySelector('#view-epg .epg-tl-focus')?.getBoundingClientRect();
    return {
      x: ring ? Math.round(ring.left) : NaN,
      y: ring ? Math.round(ring.top) : NaN,
      row: document.querySelector('#view-epg .tl-name.is-focused')?.textContent || '',
      page: Array.from(
        document.querySelectorAll('#view-epg .tl-ruler-day, #view-epg .tl-ruler-label'),
        (label) => label.textContent,
      ).join('|'),
    };
  };
  const did = {
    row: (a, b) => a.y !== b.y && a.row !== b.row && a.page === b.page,
    scroll: (a, b) => a.y === b.y && a.row !== b.row && a.page === b.page,
    cell: (a, b) => a.x !== b.x && a.y === b.y && a.row === b.row && a.page === b.page,
    page: (a, b) => a.page !== b.page && a.row === b.row,
    rows: (a, b) => a.row !== b.row && a.page === b.page,
    now: (a, b) => a.page !== b.page && a.row === b.row,
  } satisfies Record<string, (a: ReturnType<typeof state>, b: ReturnType<typeof state>) => boolean>;
  // `moves` names each sample's key; `prepare` runs unmeasured before it.
  const measure = async (label: string, moves: Move[], kind: keyof typeof did, prepare?: () => Promise<void>) => {
    const handlerValues = [];
    const frameValues: number[] = [];
    for (let index = 0; index < moves.length; index++) {
      if (prepare) await prepare();
      await sleep(0);
      const before = state();
      const started = performance.now();
      key(...KEYS[moves[index]]);
      handlerValues.push(performance.now() - started);
      await recordFrame(frameValues, started);
      const after = state();
      if (!did[kind](before, after)) {
        throw new Error(
          `Timeline ${label} sample ${String(index + 1)} (${moves[index]}) did not `
            + `${kind}: ${JSON.stringify({ before, after })}`,
        );
      }
    }
    return keyDistribution(handlerValues, frameValues);
  };
  // Presses `move` unmeasured until one does `kind`.
  const pressUntil = async (move: Move, kind: keyof typeof did, limit = 50) => {
    for (let index = 0; index < limit; index++) {
      const before = state();
      await press(move);
      if (did[kind](before, state())) return;
    }
    throw new Error(`Timeline ${move} never did ${kind}`);
  };
  const samples = (moves: Move[]) =>
    Array.from({ length: options.keySamples }, (_, index) => moves[index % moves.length]);

  const longTasks: Pick<PerformanceEntry, 'startTime' | 'duration'>[] = [];
  let observer = null;
  if (typeof PerformanceObserver !== 'undefined') {
    try {
      observer = new PerformanceObserver((list) => {
        list.getEntries().forEach((entry) => longTasks.push({
          startTime: entry.startTime,
          duration: entry.duration,
        }));
      });
      observer.observe({ entryTypes: ['longtask'] });
    } catch {
      observer = null;
    }
  }
  const started = performance.now();
  key(...KEYS.red);
  await waitFor('#view-epg .tl-row');
  const openMs = round(performance.now() - started);
  await frame();
  const finished = performance.now();
  const firstFrameMs = round(finished - started);
  if (observer) {
    observer.takeRecords().forEach((entry) => longTasks.push({
      startTime: entry.startTime,
      duration: entry.duration,
    }));
    observer.disconnect();
  }
  const openTasks = longTasks.filter(entry =>
    entry.startTime < finished && entry.startTime + entry.duration > started);
  const maxLongTaskMs = !observer ? null : round(openTasks.length
    ? Math.max(...openTasks.map(entry => entry.duration))
    : 0);
  if (!document.querySelector('#view-epg .epg-view--timeline')) {
    throw new Error('The Guide did not open in the Timeline layout');
  }
  if (!document.querySelector('#view-epg .tl-cell')) {
    throw new Error('The Timeline opened without programmes');
  }
  const openedOn = state().row;

  const rowsInPage = await measure('row', samples(['down', 'up']), 'row');
  const cellsInPage = await measure('programme', samples(['right', 'left']), 'cell');
  await pressUntil('right', 'page');
  const pageRight = await measure('page right', samples(['right']), 'page');
  // Left turns the present page back first; on a later page it is harmless.
  const now = await measure('now', samples(['red']), 'now', () => press('left'));
  const pageLeft = await measure('page left', samples(['left']), 'page');
  await press('red');
  await pressUntil('down', 'scroll');
  const scrollDown = await measure('scroll down', samples(['down']), 'scroll');
  for (let index = 0; index < 3; index++) await press('down');
  await pressUntil('up', 'scroll');
  const scrollUp = await measure('scroll up', samples(['up']), 'scroll');
  const channelDown = await measure('channel down', samples(['channelDown']), 'rows');
  const channelUp = await measure('channel up', samples(['channelUp']), 'rows');

  const surface = document.querySelector('#view-epg .epg-tl-surface');
  const rows = surface ? Array.from(surface.querySelectorAll<HTMLElement>('.tl-row')) : [];
  const count = document.querySelector('#view-epg .epg-tl-count')?.textContent || '';
  const report = {
    openMs,
    firstFrameMs,
    maxLongTaskMs,
    openedOn,
    channels: Number(count.replace(/\D/g, '')),
    rendered: rows.length,
    shownRows: rows.filter(row => row.style.visibility !== 'hidden').length,
    cells: surface ? surface.querySelectorAll('.tl-cell').length : 0,
    nodes: document.querySelectorAll('#view-epg *').length,
    rows: { inPage: rowsInPage, scrollDown, scrollUp },
    programmes: { inPage: cellsInPage, pageRight, pageLeft },
    channelDown,
    channelUp,
    now,
  };
  key('Backspace', 461);
  await waitFor('#view-channels:not(.hidden)');
  return report;
});

export function assertGuideTimelineBenchmark(report: GuideTimelineBenchmark, scale: number) {
  if (report.channels !== scale) {
    throw new Error(`Timeline counted ${String(report.channels)} channels; expected ${String(scale)}`);
  }
  if (report.openedOn !== 'Channel 0') {
    throw new Error(`Timeline opened on ${report.openedOn}; expected Channel 0`);
  }
  // About nine rows show at 1080p; the pool keeps one more on each side.
  if (!(report.shownRows > 0 && report.rendered < 30)) {
    throw new Error(`Timeline mounted ${String(report.rendered)} rows; expected 1-29`);
  }
  if (!(report.cells > report.shownRows && report.cells < 400)) {
    throw new Error(`Timeline mounted ${String(report.cells)} cells; expected 1 per row, under 400`);
  }
  if (!(report.nodes > 0 && report.nodes < 3000)) {
    throw new Error(`The Timeline Guide holds ${String(report.nodes)} nodes; expected under 3000`);
  }
}
