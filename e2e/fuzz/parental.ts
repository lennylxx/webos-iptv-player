import { expect, routeFakeAi, type Page } from '../helpers';
import { channelPlaylist } from '../fixtures/live';
import { CONFIRM, TAB_BAR, clickAt, openSettings, waitShown, type Surface } from './shared';

const PARENTAL_AVOID = ['[data-parental-change-pin]', '#view-parental-controls .source-toggle', '[data-parental-back]'];

// Types the PIN, twice when the prompt creates it.
async function passPin(page: Page): Promise<void> {
  const input = page.locator('.parental-pin-prompt:not(.hidden) .parental-pin-input');
  for (let i = 0; i < 2; i++) {
    if (!await input.waitFor({ timeout: i ? 1000 : 5000 }).then(() => true, () => false)) return;
    await input.fill('1234');
    // The next stage clears the box; a passed PIN closes the prompt.
    await expect.poll(() => input.evaluateAll((els) => els.map((el) => (el as HTMLInputElement).value).join(''))).toBe('');
  }
}

async function enterParental(page: Page): Promise<void> {
  if (!await openSettings(page, 'general') || !await clickAt(page, '#manage-parental-controls')) return;
  await passPin(page);
  await waitShown(page, '#view-parental-controls');
}

async function enterParentalAccounts(page: Page): Promise<void> {
  if (!await page.locator('#view-parental-controls').isVisible()) await enterParental(page);
  // Only the rules tab shows the avatar.
  const avatar = '#view-parental-controls .parental-account-slot .account-avatar';
  if (!await page.locator(avatar).isVisible()) await clickAt(page, '[data-parental-tab="rules"]', 1000);
  if (await clickAt(page, avatar)) await waitShown(page, '#view-parental-controls .account-menu');
}

async function enterParentalPin(page: Page): Promise<void> {
  if (!await openSettings(page, 'general')) return;
  // The first time creates the PIN, so the prompt from then on verifies it.
  if (await page.locator('#manage-parental-controls.btn-primary').count()) {
    await enterParental(page);
    await page.keyboard.press('Escape');
    if (!await waitShown(page, '#view-settings')) return;
  }
  if (await clickAt(page, '#manage-parental-controls')) await waitShown(page, '.parental-pin-prompt:not(.hidden)');
}

const VIEW = '#view-parental-controls';
const PROMPT = '.confirmation-prompt:not(.hidden)';
const REVIEW = '.suggestion-review:not(.hidden)';
const AI_ROW = `${VIEW} [data-parental-ai]`;
const SUGGEST_ROW = `${VIEW} [data-parental-suggest]`;

async function showParental(page: Page): Promise<boolean> {
  if (await page.locator(VIEW).isVisible()) return true;
  await enterParental(page);
  return page.locator(VIEW).isVisible();
}

// Remove all locks sits on the options tab; Find with AI on the rules tab.
async function showOnTab(page: Page, tab: 'rules' | 'options', selector: string): Promise<boolean> {
  if (await waitShown(page, selector, 1000)) return true;
  await clickAt(page, `${VIEW} [data-parental-tab="${tab}"]`, 1000);
  return waitShown(page, selector);
}

async function enterParentalPrompt(page: Page, variant: string | undefined): Promise<void> {
  if (!await showParental(page)) return;
  const [tab, action] = variant === 'ai'
    ? ['rules', AI_ROW] as const
    : ['options', `${VIEW} [data-parental-remove-all]`] as const;
  if (await showOnTab(page, tab, action) && await clickAt(page, action)) await waitShown(page, PROMPT);
}

// Reopens pending suggestions from their row; with none left, asks the AI
// again, whose finished run opens the review by itself.
async function enterParentalReview(page: Page): Promise<void> {
  if (await page.locator(REVIEW).isVisible() || !await showParental(page)) return;
  if (!await showOnTab(page, 'rules', `${SUGGEST_ROW}, ${AI_ROW}`)) return;
  if (await page.locator(SUGGEST_ROW).isVisible()) {
    await clickAt(page, SUGGEST_ROW);
  } else if (!await page.locator(`${VIEW} .parental-ai-row.is-busy`).isVisible()) {
    if (!await clickAt(page, AI_ROW) || !await clickAt(page, `${PROMPT} ${CONFIRM}`)) return;
  }
  await waitShown(page, REVIEW, 10_000);
}

export const parentalFuzzSurfaces: Record<string, Surface> = {
  'parental': {
    scope: 'view.parental-controls',
    shows: '#view-parental-controls',
    from: TAB_BAR, needs: ['second-account'], enter: enterParental,
    // Changing the PIN or switching the controls off ends the family.
    avoid: PARENTAL_AVOID,
    keys: ['Red', 'Green', 'Blue'],
  },
  'parental-accounts': {
    scope: 'parental.account_menu',
    shows: '#view-parental-controls .account-menu',
    from: `#view-parental-controls, ${TAB_BAR}`, needs: ['second-account'], enter: enterParentalAccounts, avoid: PARENTAL_AVOID,
  },
  'parental-pin': {
    scope: 'prompt.parental_pin',
    shows: '.parental-pin-prompt:not(.hidden)',
    from: TAB_BAR, needs: [], enter: enterParentalPin, avoid: [],
    // Wrong digits only, so the prompt errs and locks out but never opens.
    text: { kind: 'type', values: ['5', '7'] },
  },
  'parental-prompt': {
    scope: 'prompt.parental',
    shows: PROMPT,
    from: `${VIEW}, ${TAB_BAR}`,
    needs: [],
    // An AI the prompt can ask, so Find with AI shows; it is never confirmed.
    seed: async (page) => { await routeFakeAi(page, () => ({ flagged: [] })); },
    enter: enterParentalPrompt,
    variants: ['remove-all', 'ai'],
    avoid: [CONFIRM, ...PARENTAL_AVOID],
  },
  'parental-review': {
    scope: 'prompt.parental-review',
    shows: REVIEW,
    from: `${VIEW}, ${TAB_BAR}`,
    // Two dozen Live groups, so the list scrolls and single decisions leave
    // suggestions to reopen.
    needs: ['live-categories'],
    seed: async (page) => {
      // Two dozen Live groups so suggestions remain to reopen after Done.
      const playlist = channelPlaylist(200, { group: (i) => `Group ${String(i % 24 + 1)}` });
      await page.route('**/get.php*', (r) => r.fulfill({
        status: 200, contentType: 'application/x-mpegurl', body: playlist,
      }));
      // Every group flagged, half of them high-confidence.
      await routeFakeAi(page, (user) => ({
        flagged: (JSON.parse(user) as { items: Array<{ i: number }> }).items.map((item) => ({
          i: item.i, verdict: item.i % 3 ? 'mature' : 'adult', confidence: item.i % 2 ? 'low' : 'high',
        })),
      }));
    },
    enter: enterParentalReview,
    // Locking every likely group at once would leave little to review.
    avoid: ['[data-review-all]', CONFIRM, ...PARENTAL_AVOID],
  },
};
