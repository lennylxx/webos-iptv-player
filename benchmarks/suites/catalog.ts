import { INTERACTIVE_NETWORKS, type InteractiveServer } from '../fixtures/interactive.ts';
import { withFixtureServer } from '../fixtures/server.ts';
import type { BrowserDriver, Evaluate } from '../driver/cdp.ts';
import { bytesToMiB } from '../shared/helpers.ts';
import { summarizeInteractiveRun } from '../metrics/interactive.ts';
import { aggregateInteractiveRuns } from '../metrics/statistics.ts';
import { assertInteractiveFlow, waitForProbe } from './interactive.ts';
import { waitForStartupSettled } from './startup.ts';

export const catalogFixture = {
  liveEntries: 50, movies: 100_000, series: 50, m3uChannels: 1, epgProgrammes: 2,
  exportMovies: 0, exportSeries: 0,
};

function checkRequests(server: InteractiveServer) {
  const count = server.stats.byRoute['get_vod_streams&category_id'];
  if (count !== server.fixture.categories) throw new Error(`Expected ${server.fixture.categories} category requests, got ${count}`);
}

export async function measureCategoryPages(server: InteractiveServer, io: {
  retained(): Promise<number | null>;
  open(movies: number): Promise<void>;
  live(): Promise<void>;
  jump(index: number, fraction: number): Promise<void>;
}) {
  const { movies } = catalogFixture;
  const delta = (after: number | null, before: number | null) =>
    after === null || before === null ? null : bytesToMiB(after - before);
  const first = await io.retained();
  await io.open(movies);
  const coldMiB = delta(await io.retained(), first);
  await io.live();
  const before = await io.retained();
  await io.open(movies);
  const warmMiB = delta(await io.retained(), before);
  for (const fraction of [0.5, 1, 0]) {
    await io.jump(Math.min(movies - 1, movies * fraction), fraction);
  }
  const jumpMiB = delta(await io.retained(), before);
  checkRequests(server);
  return { coldMiB, warmMiB, jumpMiB };
}

async function gridTarget({ selector, text, attached, clickable }: {
  selector: string; text?: string; attached?: boolean; clickable?: boolean;
}) {
  const started = performance.now();
  while (performance.now() - started < 60_000) {
    const element = document.querySelector<HTMLElement>(selector);
    const rect = element?.getBoundingClientRect();
    if (element && rect && (attached || (rect.width && rect.height && getComputedStyle(element).visibility !== 'hidden'))
      && (text === undefined || element.textContent?.trim() === text)) {
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      if (!clickable || element.contains(document.elementFromPoint(x, y))) return { x, y };
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Catalog target not ready: ${selector}`);
}

export async function runCategoryGrid(server: InteractiveServer, io: Pick<BrowserDriver, 'click' | 'call'>,
  retained: () => Promise<number | null>) {
  const live = '#view-channels:not(.hidden) .channel-item';
  const grid = '#view-movies .catalog-grid';
  const click = async (selector: string) => {
    const { x, y } = await io.call(gridTarget, { selector, clickable: true });
    await io.click(x, y);
  };
  await io.call(gridTarget, { selector: live });
  await io.call(waitForStartupSettled, { timeoutMs: 60_000 });
  return measureCategoryPages(server, {
    retained,
    async open(movies) {
      await click('.tab-bar-item[data-section="movies"]');
      await io.call(gridTarget, { selector: '#view-movies .catalog-see-all', attached: true });
      await click('#view-movies [data-rail-see-all]');
      await io.call(gridTarget, { selector: `${grid} [data-grid-index="0"]` });
      await io.call(gridTarget, {
        selector: '#view-movies .catalog-sidebar-item.active .catalog-sidebar-count', text: String(movies),
      });
    },
    async live() {
      await click('.tab-bar-item[data-section="live"]');
      await io.call(gridTarget, { selector: live });
    },
    async jump(index, fraction) {
      await io.call(({ grid, fraction }) => {
        const el = document.querySelector<HTMLElement>(grid)!;
        el.scrollTop = el.scrollHeight * fraction;
      }, { grid, fraction });
      await io.call(gridTarget, { selector: `${grid} [data-grid-index="${index}"]`, attached: true });
    },
  });
}

declare global {
  interface Window {
    __catalogRenewals?: { renewalTx: number; keys: Set<string> };
  }
}

export function installRenewalProbe() {
  const renewals = { renewalTx: 0, keys: new Set<string>() };
  window.__catalogRenewals = renewals;
  const now = Date.now;
  Date.now = () => now() + 7 * 3600000;
  const transactions = new WeakMap<IDBTransaction, string[]>();
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (value, key) {
    const request = put.call(this, value, key);
    if (this.name === 'cache-meta' && typeof value.key === 'string'
      && value.key.includes('|vod_streams|') && value.state?.freshSince > value.timestamp) {
      const tx = this.transaction;
      let keys = transactions.get(tx);
      if (!keys) {
        keys = [];
        transactions.set(tx, keys);
        tx.addEventListener('complete', () => {
          renewals.renewalTx++;
          for (const key of keys!) renewals.keys.add(key);
        });
      }
      keys.push(value.key);
    }
    return request;
  };
}

export async function measureCategoryRenewals(server: InteractiveServer, timeoutMs: number,
  withPage: (cold: boolean, measure: (evaluate: Evaluate) => Promise<void>) => Promise<void>) {
  let totals = { renewalTx: 0, renewed: 0 };
  for (const cold of [true, false]) {
    server.setNetwork(INTERACTIVE_NETWORKS.unthrottled);
    await withPage(cold, async evaluate => {
      const raw = await waitForProbe(evaluate, {
        timeoutMs, settle: 'pending', async quiet() {
          if (cold) return true;
          totals = await evaluate(() => {
            const probe = window.__catalogRenewals;
            if (!probe) throw new Error('Missing catalog renewal probe');
            return { renewalTx: probe.renewalTx, renewed: probe.keys.size };
          });
          return totals.renewed === server.fixture.categories;
        },
      });
      const run = summarizeInteractiveRun(raw);
      assertInteractiveFlow('searchSteady', aggregateInteractiveRuns([run]), server.fixture);
      if (run.search?.partialCatalogs !== 0) throw new Error('Incomplete category renewal search');
      checkRequests(server);
    });
  }
  return totals;
}

export async function runCatalog(browserVersion: string, io: {
  network?: { deviceIp: string; advertisedHost?: string; port?: number };
  pages(server: InteractiveServer): ReturnType<typeof measureCategoryPages>;
  renewals(server: InteractiveServer): Promise<{ renewalTx: number; renewed: number }>;
}, selection?: string) {
  const scenes = selection?.split(',');
  const pages = !scenes || scenes.includes('pages')
    ? await withFixtureServer({ ...catalogFixture, ...io.network, categories: 1 }, io.pages) : null;
  if (pages && [pages.coldMiB, pages.warmMiB, pages.jumpMiB].some(value => value !== null && !Number.isFinite(value))) {
    throw new Error('Incomplete catalog pages');
  }
  const includeRenewals = !scenes || scenes.includes('renewals');
  const categories = includeRenewals ? 100 : 1;
  const renewals = includeRenewals
    ? await withFixtureServer({ ...catalogFixture, ...io.network, categories }, io.renewals) : null;
  if (renewals && (!Number.isSafeInteger(renewals.renewalTx) || renewals.renewalTx < 1 || renewals.renewed !== categories)) {
    throw new Error('Incomplete catalog renewals');
  }
  const profile = { ...catalogFixture, categories, browserVersion };
  const result = { label: 'movies', ...pages, ...renewals };
  console.log(`Catalog: ${JSON.stringify(result)}`);
  const unsupported = Object.entries(pages ?? {}).filter(([, value]) => value === null).map(([key]) => `catalog.movies.${key}`);
  return { profiles: { movies: profile }, results: [result], unsupported };
}
