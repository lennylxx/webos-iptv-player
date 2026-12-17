import { test, expect, afterQueuedTasks, enterTab, liveLoaded, scrollAndRender, type Page } from './helpers';
import { seedXtream } from './fixtures/xtream';
import { CATEGORY_PAGE_THRESHOLD } from '../src/services/catalog-chunks';

const count = CATEGORY_PAGE_THRESHOLD + 1;

async function oversizedCategory(page: Page, section: 'movies' | 'series', coldOnly = false) {
  await seedXtream(page);
  const movies = section === 'movies';
  const category = movies ? '1' : '2';
  const key = `x1|${movies ? 'vod_streams' : 'series'}|${category}`;
  const rows = Array.from({ length: count }, (_, index) => ({
    [movies ? 'stream_id' : 'series_id']: index + 1,
    name: index + 1 === count ? 'Alpha' : `Title ${index + 1}`,
    category_id: category,
    genre: index + 1 === count ? 'Group B' : 'Group A',
  }));
  let downloads = 0;
  await page.route('**/player_api.php*', route => {
    const action = new URL(route.request().url()).searchParams.get('action');
    if (action !== (movies ? 'get_vod_streams' : 'get_series')) return route.fallback();
    downloads++;
    return route.fulfill({ json: rows });
  });
  await page.addInitScript(key => {
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (this: IDBObjectStore, id: IDBValidKey | IDBKeyRange) {
      if (this.name === 'catalog-cache' && Array.isArray(id) && id[0] === key && Number(id[1]) >= 0) {
        console.debug(`category-block:${String(id[1])}`);
      }
      return get.call(this, id);
    };
    const all = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (this: IDBObjectStore, range?: IDBValidKey | IDBKeyRange | null, limit?: number) {
      if (this.name === 'catalog-cache' && range instanceof IDBKeyRange && range.lower?.[0] === key) {
        console.debug('category-full');
      }
      return all.call(this, range, limit);
    };
  }, key);
  const reads: string[] = [];
  page.on('console', msg => { if (msg.text().startsWith('category-')) reads.push(msg.text()); });
  await page.goto('/');
  await liveLoaded(page);
  const view = page.locator(`#view-${section}`);
  const more = view.locator('.catalog-see-all');
  await enterTab(page, section);
  await expect(more).toHaveCount(1);
  if (coldOnly) return { view, reads, downloads: () => downloads };
  await enterTab(page, 'live');
  await liveLoaded(page);
  reads.length = 0;
  await enterTab(page, section);
  await expect(more).toHaveCount(1);
  await view.locator('[data-rail-see-all]').click();
  await expect(view.locator('.catalog-sidebar-item.active .catalog-sidebar-count')).toHaveText(String(count));
  await expect(view.locator('.catalog-grid [data-item-id="1"]')).toBeVisible();
  expect(downloads).toBe(1);
  expect(reads).toEqual(['category-block:0']);
  return { view, reads, downloads: () => downloads };
}

async function expectNoFullList(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('HeapProfiler.collectGarbage');
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'Array.prototype' });
    const { objects } = await cdp.send('Runtime.queryObjects', { prototypeObjectId: result.objectId! });
    const lists = await cdp.send('Runtime.callFunctionOn', {
      objectId: objects.objectId!,
      functionDeclaration: `function () {
        return this.filter(rows => rows.length === ${count} && rows[0] && rows[0].streamId === '1').length;
      }`,
      returnByValue: true,
    });
    expect(lists.result.value).toBe(0);
  } finally {
    await cdp.detach();
  }
}

test('a cold paged rail releases the complete download while still visible', async ({ page }) => {
  await oversizedCategory(page, 'movies', true);
  await expectNoFullList(page);
});

test('a hidden title stays out of the rail without retaining the full grid', async ({ page }) => {
  const { view, downloads } = await oversizedCategory(page, 'movies');
  const grid = view.locator('.catalog-grid');
  await grid.locator('[data-item-id="2"]').click();
  const hide = view.locator('.movies-detail [data-action="hide"]');
  await hide.click();
  await expect(hide).toHaveClass(/\bon\b/);
  await page.keyboard.press('Escape');
  await expect(grid.locator('[data-grid-index="1"] [data-item-id="3"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(view.locator('.catalog-rail [data-item-id="3"]')).toBeVisible();
  await expect(view.locator('.catalog-rail [data-item-id="2"]')).toHaveCount(0);
  await expectNoFullList(page);
  await view.locator('[data-rail-see-all]').click();
  await expect(view.locator('.catalog-sidebar-item.active .catalog-sidebar-count')).toHaveText(String(count - 1));
  await expect(grid.locator('[data-grid-index="1"] [data-item-id="3"]')).toBeVisible();
  expect(downloads()).toBe(1);
});

test('Back after hiding a title preserves its column beyond the initial rail placeholders', async ({ page }) => {
  const { view } = await oversizedCategory(page, 'movies', true);
  const rail = view.locator('[data-rail-key="cat:1"]');
  await rail.locator('[data-item-id="1"]').hover();
  for (let i = 1; i < 18; i++) await page.keyboard.press('ArrowRight');
  await expect(rail.locator('[data-item-id="18"]')).toHaveClass(/focused/);
  await page.keyboard.press('Enter');
  const hide = view.locator('.movies-detail [data-action="hide"]');
  await hide.click();
  await expect(hide).toHaveClass(/\bon\b/);
  await page.keyboard.press('Escape');
  const neighbor = rail.locator('[data-item-id="19"]');
  await expect(neighbor).toHaveClass(/focused/);
  await expect(neighbor).toBeInViewport();
});

test('a title in a second category opens from its own rail and grid outside the original page', async ({ page }) => {
  await seedXtream(page);
  await page.route('**/player_api.php*', route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('action') === 'get_vod_categories') {
      return route.fulfill({ json: [{ category_id: '1', category_name: 'Cat A' }, { category_id: '2', category_name: 'Cat B' }] });
    }
    if (params.get('action') !== 'get_vod_streams') return route.fallback();
    const row = (id: number) => ({ stream_id: id, name: `Title ${id}`, category_id: '1' });
    return route.fulfill({ json: params.get('category_id') === '1'
      ? Array.from({ length: count }, (_, i) => row(i + 1)) : [row(121)] });
  });
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, 'movies');
  const view = page.locator('#view-movies');
  await expect(view.locator('[data-rail-key="cat:1"] .catalog-see-all')).toHaveCount(1);
  const rail = view.locator('[data-rail-key="cat:2"]');
  await rail.locator('[data-item-id="121"]').hover();
  await expect(view.locator('.catalog-hero-title')).toHaveText('Title 121');
  await rail.locator('[data-rail-see-all]').click();
  const tile = view.locator('.catalog-grid [data-item-id="121"]');
  await expect(tile).toHaveAttribute('data-category-id', '1');
  await tile.hover();
  await page.keyboard.press('Enter');
  await expect(view.locator('.catalog-layer-detail')).not.toHaveClass(/catalog-layer-hidden/);
});

test('a delayed filter leaves an open genre menu in control until Back', async ({ page }) => {
  const { view } = await oversizedCategory(page, 'movies');
  await page.evaluate(() => {
    const getAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (this: IDBObjectStore, range?: IDBValidKey | IDBKeyRange | null, limit?: number) {
      const request = getAll.call(this, range, limit);
      if (this.name !== 'catalog-cache' || !(range instanceof IDBKeyRange) || range.lower[0] !== 'x1|vod_streams|1') return request;
      IDBObjectStore.prototype.getAll = getAll;
      Object.defineProperty(request, 'onsuccess', {
        set(callback: () => void) {
          this.addEventListener('success', () => Object.assign(window, { finishFilter: callback }));
        },
      });
      return request;
    };
  });
  const show = view.locator('#movies-grid-show');
  await show.locator('.dropdown-trigger').click();
  await show.locator('[data-dropdown-value="unwatched"]').click();
  await page.waitForFunction(() => 'finishFilter' in window);
  const genre = view.locator('#movies-grid-genre');
  await genre.locator('.dropdown-trigger').click();
  await expect(genre.locator('[data-dropdown-value="all"]')).toHaveClass(/focused/);
  await page.evaluate(() => (window as typeof window & { finishFilter(): void }).finishFilter());
  await afterQueuedTasks(page);
  await expect(genre.locator('[data-dropdown-value="all"]')).toHaveClass(/focused/);
  await page.keyboard.press('Escape');
  await expect(genre.locator('.dropdown-trigger')).toHaveClass(/focused/);
  await expect(view.locator('.catalog-grid [data-item-id="1"]')).toBeVisible();
});

for (const section of ['movies', 'series'] as const) {
  test(`${section} pages a large category and keeps the last title selectable`, async ({ page }) => {
    const { view, reads, downloads } = await oversizedCategory(page, section);
    const grid = view.locator('.catalog-grid');
    await grid.locator('[data-item-id="1"]').hover();
    await page.keyboard.press('ArrowDown');
    await expect(grid.locator('.focused')).toHaveCount(1);
    const columns = await grid.locator('.catalog-grid-cell').evaluateAll(cells =>
      cells.filter(cell => cell.getBoundingClientRect().top === cells[0].getBoundingClientRect().top).length);
    expect(columns).toBeGreaterThan(0);
    const start = Number(await grid.locator('.focused').getAttribute('data-item-id'));
    for (let i = start; i <= 100; i += columns) {
      await page.keyboard.press('ArrowDown');
      await expect(grid.locator('.focused')).toHaveAttribute('data-item-id', String(i + columns));
    }
    // Let the keyboard scroll guard finish before a separate pointer scroll.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await scrollAndRender(grid, await grid.evaluate(el => el.scrollHeight));
    const last = grid.locator(`[data-item-id="${count}"]`);
    await expect(last).toBeInViewport();
    await expect(last).toContainText('Alpha');
    expect(reads).not.toContain('category-full');
    expect(reads).not.toContain('category-block:2');
    await last.click();
    await expect(view.locator('.catalog-layer-detail')).not.toHaveClass(/catalog-layer-hidden/);
    await page.keyboard.press('Escape');
    await expect(last).toHaveClass(/focused/);
    await expect(last).toBeInViewport();
    expect(downloads()).toBe(1);
  });
}

test('a delayed category page takes the latest D-pad target, not the previous ring', async ({ page }) => {
  const { view } = await oversizedCategory(page, 'movies');
  const grid = view.locator('.catalog-grid');
  await grid.locator('[data-item-id="1"]').hover();
  await page.keyboard.press('ArrowDown');
  const current = grid.locator('.focused');
  await expect(current).toHaveCount(1);
  const start = Number(await current.getAttribute('data-item-id'));
  const columns = await grid.locator('.catalog-grid-cell').evaluateAll(cells =>
    cells.filter(cell => cell.getBoundingClientRect().top === cells[0].getBoundingClientRect().top).length);
  expect(columns).toBeGreaterThan(0);
  await page.evaluate(() => {
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
      const request = get.call(this, key);
      if (this.name !== 'catalog-cache' || !Array.isArray(key) || key[1] !== -1) return request;
      IDBObjectStore.prototype.get = get;
      Object.defineProperty(this.transaction, 'oncomplete', {
        set(callback: () => void) {
          this.addEventListener('complete', () => Object.assign(window, { finishCategoryPage: callback }));
        },
      });
      return request;
    };
  });
  const presses = Math.ceil((110 - start) / columns);
  const edge = Math.ceil((90 - start) / columns);
  for (let i = 0; i < edge; i++) await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => 'finishCategoryPage' in window);
  await expect(current).toBeInViewport();
  const held = await current.getAttribute('data-item-id');
  await page.keyboard.press('ArrowRight');
  await expect(current).toHaveAttribute('data-item-id', held!);
  await page.keyboard.press('Enter');
  await expect(view.locator('.catalog-layer-detail')).toHaveClass(/catalog-layer-hidden/);
  await page.keyboard.press('ArrowLeft');
  for (let i = edge; i < presses; i++) await page.keyboard.press('ArrowDown');
  await expect(current).toHaveCount(1);
  await page.evaluate(() => (window as typeof window & { finishCategoryPage(): void }).finishCategoryPage());
  await expect(current).toHaveAttribute('data-item-id', String(start + presses * columns));
  await expect(current).toBeInViewport();
});

test('a non-default category sort considers the entire list', async ({ page }) => {
  const { view, downloads } = await oversizedCategory(page, 'movies');
  const sort = view.locator('#movies-grid-sort');
  await sort.locator('.dropdown-trigger').click();
  await sort.locator('[data-dropdown-value="name"]').click();
  await expect(view.locator('.catalog-grid [data-grid-index="0"]')).toContainText('Alpha');
  await afterQueuedTasks(page);
  await sort.locator('.dropdown-trigger').hover();
  await page.keyboard.press('Enter');
  await expect(sort.locator('.dropdown-trigger')).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('ArrowUp');
  await expect(sort.locator('[data-dropdown-value="default"]')).toHaveClass(/focused/);
  await page.keyboard.press('Enter');
  await expect(view.locator('.catalog-grid [data-grid-index="0"]')).toContainText('Title 1');
  await expectNoFullList(page);
  expect(downloads()).toBe(1);
});

test('large category filters include genres and titles beyond the first page', async ({ page }) => {
  const { view, downloads } = await oversizedCategory(page, 'movies');
  const genre = view.locator('#movies-grid-genre');
  await genre.locator('.dropdown-trigger').click();
  await genre.locator('[data-dropdown-value="g1"]').click();
  await expect(view.locator('.catalog-grid .catalog-tile')).toHaveCount(1);
  await expect(view.locator('.catalog-grid .catalog-tile')).toContainText('Alpha');
  expect(downloads()).toBe(1);
});

test('a stale snapshot reopens at the pointer scroll target without expanding the list', async ({ page }) => {
  const { view, reads, downloads } = await oversizedCategory(page, 'movies');
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('catalog-cache', 'readwrite');
      const range = IDBKeyRange.bound(['x1|vod_streams|1', -1], ['x1|vod_streams|1', Infinity]);
      // A same-millisecond replacement still gets a different write ID.
      const cursor = tx.objectStore('catalog-cache').openCursor(range);
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) return;
        row.update({ ...row.value, writeId: 'replacement' });
        row.continue();
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }));
  const grid = view.locator('.catalog-grid');
  await scrollAndRender(grid, await grid.evaluate(el => el.scrollHeight));
  await expect(grid.locator(`[data-item-id="${count}"]`)).toBeInViewport();
  expect(reads).not.toContain('category-full');
  expect(downloads()).toBe(1);
});

test('a browse sort updates the automatic hero and the rail together', async ({ page }) => {
  const { view } = await oversizedCategory(page, 'movies', true);
  const sort = view.locator('#movies-browse-sort');
  await sort.locator('.dropdown-trigger').click();
  await sort.locator('[data-dropdown-value="name"]').click();
  await expect(view.locator('.catalog-rail .catalog-tile-name').first()).toHaveText('Alpha');
  await expect(view.locator('.catalog-hero-title')).toHaveText('Alpha');
});

for (const key of ['Enter', 'ArrowDown']) {
  test(`${key} during the first large category query enters its first match`, async ({ page }) => {
    const { view } = await oversizedCategory(page, 'movies');
    const input = view.locator('.catalog-filter-input');
    await input.fill('Alpha');
    await input.press(key);
    await expect(view.locator(`.catalog-grid [data-item-id="${count}"]`)).toHaveClass(/focused/);
  });
}

async function delayedSidebarCategory(page: Page) {
  await seedXtream(page);
  let started!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const response = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/player_api.php*', async route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('action') === 'get_vod_categories') {
      return route.fulfill({ json: Array.from({ length: 90 }, (_, i) => ({
        category_id: String(i + 1), category_name: `Group ${i + 1}`,
      })) });
    }
    if (params.get('action') !== 'get_vod_streams') return route.fallback();
    const id = params.get('category_id');
    if (id === '8') { started(); await response; }
    return route.fulfill({ json: [{ stream_id: 1, name: 'Title', category_id: id, genre: id === '8' ? 'Group A, Group B' : '' }] });
  });
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, 'movies');
  const view = page.locator('#view-movies');
  await view.locator('[data-rail-see-all]').first().click();
  await view.locator('[data-sidebar-key="side:c:8"]').click();
  await waiting;
  return { view, release };
}

test('a sidebar category landing under a new menu waits for the viewer to close it', async ({ page }) => {
  const { view, release } = await delayedSidebarCategory(page);
  const show = view.locator('#movies-grid-show');
  await show.locator('.dropdown-trigger').click();
  await expect(show.locator('[data-dropdown-value="all"]')).toHaveClass(/focused/);
  release();
  await expect(view.locator('[data-sidebar-key="side:c:8"] .catalog-sidebar-count')).toHaveText('1');
  await afterQueuedTasks(page);
  await expect(show.locator('[data-dropdown-value="all"]')).toHaveClass(/focused/);
  await page.keyboard.press('Escape');
  await expect(show.locator('.dropdown-trigger')).toHaveClass(/focused/);
  await expect(view.locator('.catalog-grid [data-category-id="8"]')).toBeVisible();
});

test('a new genre control does not swallow the first pointer click switching menus', async ({ page }) => {
  const { view, release } = await delayedSidebarCategory(page);
  const sort = view.locator('#movies-grid-sort');
  const show = view.locator('#movies-grid-show');
  await sort.locator('.dropdown-trigger').click();
  await expect(sort).toHaveClass(/\bopen\b/);
  release();
  await expect(view.locator('[data-sidebar-key="side:c:8"] .catalog-sidebar-count')).toHaveText('1');
  await afterQueuedTasks(page);
  await expect(view.locator('#movies-grid-genre')).toHaveCount(0);
  await show.locator('.dropdown-trigger').click();
  await expect(view.locator('#movies-grid-genre')).toBeVisible();
  await expect(show).toHaveClass(/\bopen\b/);
  await expect(show.locator('[data-dropdown-value="all"]')).toHaveClass(/focused/);
});

test('a late category count does not scroll the sidebar back to its selection', async ({ page }) => {
  const { view, release } = await delayedSidebarCategory(page);
  const side = view.locator('.catalog-sidebar-list');
  await scrollAndRender(side, 3200);
  await expect.poll(() => side.evaluate(el => el.scrollTop)).toBe(3200);
  release();
  await expect(view.locator('.catalog-grid [data-category-id="8"]')).toBeVisible();
  expect(await side.evaluate(el => el.scrollTop)).toBe(3200);
});
