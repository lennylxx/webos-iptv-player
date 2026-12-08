import {
  liveLoaded,
  test,
  expect,
  routePlaylist,
  routeFakeAi,
  seedPlaylist,
  fakeAiConfig,
  afterQueuedTasks,
  type Page,
} from './helpers';

// Tidy up in the Live list's edit mode: built-in and AI suggestions to clean
// names, hide duplicate streams, and move channels out of the catch-all
// group, each applied or dismissed in the suggestion review.

const YELLOW = 405;
const BACK = 461;
const ENTER = 13;
const UP = 38;
const RIGHT = 39;

const TIDY_M3U = [
  '#EXTM3U',
  '#EXTINF:-1 group-title="News",Alpha News FHD',
  'http://streams.example.com/1.m3u8',
  '#EXTINF:-1 group-title="News",Alpha News SD',
  'http://streams.example.com/2.m3u8',
  '#EXTINF:-1,Bravo Sports',
  'http://streams.example.com/3.m3u8',
  '#EXTINF:-1 group-title="Sports",Delta Sports',
  'http://streams.example.com/4.m3u8',
  '#EXTINF:-1,Charlie',
  'http://streams.example.com/5.m3u8',
  '#EXTINF:-1 group-title="News",Golf ~VIP',
  'http://streams.example.com/6.m3u8',
].join('\n');

function key(page: Page, keyCode: number): Promise<void> {
  return page.evaluate(
    (k) => { document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: k, bubbles: true })); },
    keyCode,
  );
}

function names(page: Page): Promise<string[]> {
  return page.locator('.channel-main .channel-name').allInnerTexts();
}

async function boot(page: Page): Promise<void> {
  await routePlaylist(page, TIDY_M3U);
  await seedPlaylist(page);
  await page.goto('/');
  await liveLoaded(page);
  await page.mouse.move(1, 1);
}

async function tidyUp(page: Page): Promise<void> {
  await key(page, YELLOW);
  await page.locator('.edit-hints [data-tidy-action]').click();
}

function detail(page: Page, name: string) {
  return row(page, name).locator('.suggestion-review-detail');
}

function row(page: Page, name: string) {
  const exact = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  return page.locator('.suggestion-review-row')
    .filter({ has: page.locator('.suggestion-review-name', { hasText: exact }) });
}

test('built-in suggestions rename, hide a duplicate, and regroup, and stay after a reload', async ({ page }) => {
  await boot(page);
  await tidyUp(page);

  const review = page.locator('.suggestion-review');
  await expect(review.locator('.suggestion-review-row')).toHaveCount(3);
  await expect(detail(page, 'Alpha News FHD')).toHaveText('Rename to “Alpha News”');
  await expect(detail(page, 'Alpha News SD')).toHaveText('Duplicate of “Alpha News FHD”');
  await expect(detail(page, 'Bravo Sports')).toHaveText('Move to “Sports”');
  await expect(review.locator('.suggestion-review-row em')).toHaveCount(0);
  await expect(review.locator('.suggestion-review-caption', { hasText: 'Built-in suggestions' })).toBeVisible();
  // No AI is set up, so the review offers none.
  await expect(review.locator('[data-review-action]')).toHaveCount(0);

  await review.locator('[data-review-all]').click();
  await expect(review.locator('.suggestion-review-row.is-accepted')).toHaveCount(3);
  await review.locator('[data-review-done]').click();
  await expect(review).toBeHidden();
  await expect(page.locator('.edit-hints [data-tidy-action]')).toHaveClass(/focused/);

  await key(page, YELLOW);
  await expect(page.locator('[data-tidy-action]')).toHaveCount(0);
  await page.reload();
  await liveLoaded(page);
  expect(await names(page)).toEqual(['Alpha News', 'Bravo Sports', 'Delta Sports', 'Charlie', 'Golf ~VIP']);
  await page.locator('[data-group="source:Sports"]').click();
  expect(await names(page)).toEqual(['Bravo Sports', 'Delta Sports']);
});

test('the detail line reads at 20px, scaled with the text size, under the title', async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem('iptv_text_size', JSON.stringify('150')); });
  await boot(page);
  await tidyUp(page);
  const line = detail(page, 'Alpha News FHD');
  await expect(line).toBeVisible();
  const box = await row(page, 'Alpha News FHD').evaluate((el) => {
    const name = el.querySelector('.suggestion-review-name')!.getBoundingClientRect();
    const text = el.querySelector('.suggestion-review-detail')!;
    const rect = text.getBoundingClientRect();
    return { size: getComputedStyle(text).fontSize, below: rect.top >= name.bottom - 1, inside: rect.bottom <= el.getBoundingClientRect().bottom };
  });
  expect(box).toEqual({ size: '30px', below: true, inside: true });
});

test('undo restores a change, and a dismissed suggestion stays dismissed', async ({ page }) => {
  await boot(page);
  await tidyUp(page);

  await row(page, 'Alpha News FHD').locator('[data-key^="a|"]').click();
  await expect(page.locator('.channel-main .channel-name', { hasText: /^Alpha News$/ })).toHaveCount(1);
  await row(page, 'Alpha News FHD').locator('[data-key^="u|"]').click();
  await expect(page.locator('.channel-main .channel-name', { hasText: 'Alpha News FHD' })).toHaveCount(1);

  await row(page, 'Bravo Sports').locator('[data-key^="r|"]').click();
  await page.locator('.suggestion-review [data-review-done]').click();
  await page.locator('.edit-hints [data-tidy-action]').click();
  await expect(page.locator('.suggestion-review-row')).toHaveCount(2);
  await expect(row(page, 'Bravo Sports')).toHaveCount(0);
});

test('Find with AI in the review finds more, sees only names, and its picks are marked', async ({ page }) => {
  const server = await routeFakeAi(page, (user) => {
    const items = (JSON.parse(user) as { items: Array<{ i: number; n: string; g?: number }> }).items;
    const at = (name: string) => items.find(item => item.n === name)?.i ?? -1;
    return {
      names: [{ i: at('Golf ~VIP'), n: 'Golf', c: 'high' }],
      genres: [{ i: at('Charlie'), g: 'news', c: 'low' }],
      same: [],
    };
  });
  await boot(page);
  await tidyUp(page);

  // The review opens at once on the built-in suggestions; nothing is sent yet.
  const review = page.locator('.suggestion-review');
  await expect(review.locator('.suggestion-review-row')).toHaveCount(3);
  await expect(page.locator('.confirmation-prompt:not(.hidden)')).toHaveCount(0);
  const action = review.locator('[data-review-action]');
  await expect(action).toHaveText('Find with AI');
  await expect(action.locator('.ai-icon svg')).toHaveCount(1);
  expect(server.sent).toHaveLength(0);

  await action.click();
  const prompt = page.locator('.confirmation-prompt');
  await expect(prompt.locator('.confirmation-message')).toHaveText('About 1 request will be sent to your AI server.');
  await prompt.locator('[data-confirm-action="confirm"]').click();

  await expect(review.locator('.suggestion-review-row')).toHaveCount(5);
  await expect(detail(page, 'Golf ~VIP')).toHaveText('Rename to “Golf”');
  await expect(row(page, 'Golf ~VIP').locator('em')).toHaveText(['Likely']);
  await expect(detail(page, 'Charlie')).toHaveText('Move to “News”');
  await expect(row(page, 'Charlie').locator('em')).toHaveText(['Possible']);
  await expect(review.locator('.suggestion-review-caption', { hasText: 'AI suggestions' })).toBeVisible();
  await expect(review.locator('.suggestion-review-notice')).toContainText('Nothing changes until you choose Apply.');
  // A finished check takes its action away.
  await expect(action).toHaveCount(0);

  expect(server.sent).toHaveLength(1);
  const sent = JSON.parse(server.sent[0]) as { items: Array<{ n: string }> };
  // The rules hide the SD stream already; the rest go by their cleaned names.
  expect(sent.items.map(item => item.n).sort()).toEqual(
    ['Alpha News', 'Bravo Sports', 'Charlie', 'Delta Sports', 'Golf ~VIP']);
  expect(server.sent[0]).not.toContain('http');
});

test('Cancel and Back on the request count return to Find with AI, sending nothing', async ({ page }) => {
  const server = await routeFakeAi(page, () => ({ names: [], genres: [], same: [] }));
  await boot(page);
  await tidyUp(page);
  const action = page.locator('.suggestion-review [data-review-action]');
  await expect(page.locator('.suggestion-review [data-key^="a|"]').first()).toHaveClass(/focused/);
  await key(page, UP);
  await key(page, RIGHT);
  await expect(action).toHaveClass(/focused/);

  for (const answer of ['cancel', 'back'] as const) {
    await key(page, ENTER);
    const prompt = page.locator('.confirmation-prompt');
    await expect(prompt.locator('[data-confirm-action="confirm"]')).toHaveClass(/focused/);
    if (answer === 'back') await key(page, BACK);
    else await prompt.locator('[data-confirm-action="cancel"]').click();
    await expect(prompt).toBeHidden();
    await expect(page.locator('.suggestion-review')).toBeVisible();
    await expect(action).toHaveClass(/focused/);
  }
  expect(server.sent).toHaveLength(0);
});

test('an empty review still offers Find with AI, and its results fill the list', async ({ page }) => {
  await routeFakeAi(page, (user) => {
    const items = (JSON.parse(user) as { items: Array<{ i: number; n: string }> }).items;
    return { names: [{ i: items.find(item => item.n === 'Golf ~VIP')!.i, n: 'Golf', c: 'high' }], genres: [], same: [] };
  });
  await routePlaylist(page, [
    '#EXTM3U',
    '#EXTINF:-1 group-title="News",Golf ~VIP',
    'http://streams.example.com/1.m3u8',
    '#EXTINF:-1 group-title="Sports",Delta Sports',
    'http://streams.example.com/2.m3u8',
  ].join('\n'));
  await seedPlaylist(page);
  await page.goto('/');
  await liveLoaded(page);
  await page.mouse.move(1, 1);
  await tidyUp(page);

  const review = page.locator('.suggestion-review');
  await expect(review.locator('.suggestion-review-empty')).toHaveText('No suggestions');
  const action = review.locator('[data-review-action]');
  await expect(action).toHaveClass(/focused/);
  await key(page, ENTER);
  await page.locator('.confirmation-prompt [data-confirm-action="confirm"]').click();
  await expect(detail(page, 'Golf ~VIP')).toHaveText('Rename to “Golf”');
  await expect(review.locator('.suggestion-review-empty')).toHaveCount(0);
  await expect(action).toHaveCount(0);
});

test('a genre moves channels to the group already named for it, in any UI language', async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem('iptv_locale', JSON.stringify('zh-CN')); });
  await boot(page);
  await tidyUp(page);

  // The playlist's "Sports" group, not a new group named in the UI's language.
  await expect(detail(page, 'Bravo Sports')).toHaveText('移动到“Sports”');
  await row(page, 'Bravo Sports').locator('[data-key^="a|"]').click();
  await page.locator('.suggestion-review [data-review-done]').click();
  await expect(page.locator('.suggestion-review')).toBeHidden();
  await key(page, YELLOW);
  await expect(page.locator('[data-tidy-action]')).toHaveCount(0);
  await expect(page.locator('[data-group="source:体育"]')).toHaveCount(0);
  await page.locator('[data-group="source:Sports"]').click();
  await expect.poll(() => names(page)).toEqual(['Bravo Sports', 'Delta Sports']);
});

// Enough channels for several requests at the smallest context size.
function manyChannels(): string {
  const lines = ['#EXTM3U'];
  for (let i = 0; i < 90; i++) {
    lines.push(`#EXTINF:-1 group-title="News",Ch ${String(i).padStart(2, '0')} ~VIP`, `http://streams.example.com/${i}.m3u8`);
  }
  return lines.join('\n');
}

test('each answered request adds its rows while the action counts on, and OK on it stops the check', async ({ page }) => {
  const releases: Array<() => void> = [];
  let calls = 0;
  const server = await routeFakeAi(page, async (user) => {
    calls++;
    if (calls >= 2) await new Promise<void>((resolve) => { releases.push(resolve); });
    const items = (JSON.parse(user) as { items: Array<{ i: number; n: string }> }).items;
    return { names: items.map(item => ({ i: item.i, n: item.n.slice(0, -5), c: 'high' })), genres: [], same: [] };
  });
  await page.addInitScript((config) => { localStorage.setItem('iptv_llm', config); }, fakeAiConfig({ contextTokens: 2048 }));
  await routePlaylist(page, manyChannels());
  await seedPlaylist(page);
  await page.goto('/');
  await liveLoaded(page);
  await page.mouse.move(1, 1);
  await tidyUp(page);

  const review = page.locator('.suggestion-review');
  const action = review.locator('[data-review-action]');
  await expect(action).toHaveClass(/focused/);
  await key(page, ENTER);
  await page.locator('.confirmation-prompt [data-confirm-action="confirm"]').click();
  // A remote server takes two at once: the first answers, the next two wait.
  await expect.poll(() => calls).toBe(3);
  await expect(action).toContainText(/Checking with AI… 1\/[3-9]/);
  await expect(action.locator('.edit-key.key-ok')).toHaveCount(1);
  await expect(action).toContainText('Stop');
  await expect(review.locator('.suggestion-review-caption', { hasText: 'AI suggestions' })).toHaveCount(1);
  await expect(row(page, 'Ch 00 ~VIP')).toHaveCount(1);
  // Focus stays on the action as the rows come in.
  await expect(action).toHaveClass(/focused/);

  await key(page, ENTER);
  releases.forEach(release => release());
  await expect(action).toHaveText('Find with AI');
  await expect(action).toHaveClass(/focused/);
  expect(server.sent).toHaveLength(3);
});

test('closing the review stops the AI check, and what it would have found never shows', async ({ page }) => {
  let release: () => void = () => undefined;
  const server = await routeFakeAi(page, async (user) => {
    await new Promise<void>((resolve) => { release = resolve; });
    const items = (JSON.parse(user) as { items: Array<{ i: number; n: string }> }).items;
    return { names: [{ i: items.find(item => item.n === 'Golf ~VIP')!.i, n: 'Golf', c: 'high' }], genres: [], same: [] };
  });
  await boot(page);
  await tidyUp(page);
  const review = page.locator('.suggestion-review');
  await review.locator('[data-review-action]').click();
  await page.locator('.confirmation-prompt [data-confirm-action="confirm"]').click();
  await expect(review.locator('[data-review-action]')).toContainText('Checking with AI');
  await expect.poll(() => server.sent.length).toBe(1);
  await key(page, BACK);
  await expect(review).toBeHidden();
  await expect(page.locator('.edit-hints [data-tidy-action]')).toHaveClass(/focused/);
  release();
  await afterQueuedTasks(page);

  await page.locator('.edit-hints [data-tidy-action]').click();
  await expect(review.locator('.suggestion-review-row')).toHaveCount(3);
  await expect(review.locator('[data-review-action]')).toHaveText('Find with AI');
  await expect(row(page, 'Golf ~VIP')).toHaveCount(0);
  await expect(review.locator('.suggestion-review-notice')).toHaveCount(0);
});

test('the action row fits Checking with AI and Stop at text size 150 in long languages', async ({ page }) => {
  await routeFakeAi(page, () => new Promise<never>(() => undefined));
  await boot(page);
  for (const locale of ['de', 'ru', 'uk', 'tr']) {
    await page.evaluate((value) => {
      localStorage.setItem('iptv_locale', JSON.stringify(value));
      localStorage.setItem('iptv_text_size', JSON.stringify('150'));
    }, locale);
    await page.reload();
    await liveLoaded(page);
    await tidyUp(page);
    await page.locator('.suggestion-review [data-review-action]').click();
    await page.locator('.confirmation-prompt [data-confirm-action="confirm"]').click();
    await expect(page.locator('.suggestion-review [data-review-action] .edit-key.key-ok')).toHaveCount(1);
    const fit = await page.locator('.suggestion-review-actions').evaluate((row) => ({
      overflow: row.scrollWidth - row.clientWidth,
      right: row.lastElementChild!.getBoundingClientRect().right - row.getBoundingClientRect().right,
    }));
    expect(fit.overflow, locale).toBeLessThanOrEqual(0);
    expect(fit.right, locale).toBeLessThanOrEqual(0);
  }
});
