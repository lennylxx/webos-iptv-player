import { routeFakeAi, type Page } from '../helpers';
import { channelPlaylist } from '../fixtures/live';
import { hover } from '../navigation-helpers';
import {
  CONFIRM, TAB_BAR, channelKey, channelUrl, clickAt, openSettings, openTab, pressRemote, waitShown,
  type Surface,
} from './shared';

async function enterLiveCategories(page: Page): Promise<void> {
  if (await openSettings(page, 'sources') && await clickAt(page, '.xtream-card .xtream-live-categories')) {
    await waitShown(page, '.live-category-picker');
  }
}

async function enterChannelEditor(page: Page, from: string | undefined): Promise<void> {
  if (from === 'settings') {
    if (!await openSettings(page, 'sources') || !await clickAt(page, '#edit-channel-list')) return;
  } else {
    if (!await openTab(page, 'live') || !await waitShown(page, '#view-channels [data-list-position="0"]')) return;
    // Recently Watched can't be edited, and Favorites picks favorites instead.
    await clickAt(page, '#view-channels .group-item[data-key="g:builtin:all"]', 1000);
    await pressRemote(page, 'Yellow');
  }
  await waitShown(page, '#view-channels .channel-view.editing');
}

const VIEW = '#view-channels .channel-view';
const EDITING = `${VIEW}.editing`;
const MANAGING = `${VIEW}.favorite-managing`;
const ROW0 = '#view-channels .channel-main [data-list-position="0"]';
const GROUP_PICKER = `${VIEW} > .group-picker:not(.epg-mapping-picker):not(.epg-offset-picker)`;
const GROUP_LIST = `${GROUP_PICKER} > .group-picker-list`;
// Whatever the walk left open over the list: a picker, a text field, or
// favorites management.
const EPG_MENU = `${VIEW} .edit-epg-menu`;
const LEFT_OPEN = `${VIEW} > .group-picker, ${VIEW} .edit-text-input, ${EPG_MENU}, ${MANAGING}`;
const DONE_EDITING = '[data-edit-action="yellow"]';
const TIDY = '#view-channels [data-tidy-action]';
const TIDY_PROMPT = '.confirmation-prompt:not(.hidden)';
const TIDY_REVIEW = '.suggestion-review:not(.hidden)';
const TIDY_AI = `${TIDY_REVIEW} [data-review-action]`;

// Tidy up from edit mode opens its review.
async function enterTidy(page: Page): Promise<void> {
  if (!await page.locator(EDITING).isVisible()) await enterChannelEditor(page, undefined);
  if (await clickAt(page, TIDY)) await waitShown(page, TIDY_REVIEW);
}

// Find with AI in the review asks to confirm the request count.
async function enterTidyConfirm(page: Page): Promise<void> {
  if (!await shown(page, TIDY_REVIEW)) await enterTidy(page);
  if (await clickAt(page, TIDY_AI)) await waitShown(page, TIDY_PROMPT);
}

async function shown(page: Page, selector: string): Promise<boolean> {
  return page.locator(selector).first().isVisible().catch(() => false);
}

// Live, scrolled back to its first row, so the enters below find it.
async function openLive(page: Page): Promise<boolean> {
  if (!await shown(page, '#view-channels') && !await openTab(page, 'live')) return false;
  if (!await waitShown(page, '#view-channels .channel-main')) return false;
  await page.locator('#view-channels .channel-main').evaluate((el) => { el.scrollTop = 0; }).catch(() => undefined);
  if (!await shown(page, ROW0)) {
    await clickAt(page, '#view-channels .group-item[data-key="g:builtin:all"]', 1000);
  }
  return waitShown(page, ROW0);
}

// Back out of what the walk left open, one layer a press; a press that lands
// on the tab bar first only hands the keys back.
async function closeLeftOpen(page: Page, keep?: string): Promise<void> {
  for (let i = 0; i < 5; i++) {
    if (keep && await shown(page, keep)) return;
    if (!await shown(page, LEFT_OPEN)) return;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
  }
}

// Back out of edit mode too, to the plain list.
async function toBrowse(page: Page): Promise<boolean> {
  if (!await openLive(page)) return false;
  await closeLeftOpen(page);
  for (let i = 0; i < 3 && await shown(page, EDITING); i++) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
  }
  return !await shown(page, `${EDITING}, ${MANAGING}`);
}

// Edit mode with the first channel grabbed, as every edit overlay needs.
async function grabFirst(page: Page): Promise<boolean> {
  if (!await openLive(page)) return false;
  await closeLeftOpen(page);
  if (!await shown(page, EDITING)) {
    // Recently Watched can't be edited, and Favorites picks favorites instead.
    await clickAt(page, '#view-channels .group-item[data-key="g:builtin:all"]', 1000);
    await pressRemote(page, 'Yellow');
    if (!await waitShown(page, EDITING)) return false;
    await waitShown(page, ROW0);
  }
  const grabbed = `${ROW0}.grabbed`;
  if (await shown(page, grabbed)) return true;
  await hover(page.locator(ROW0).first());
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press('Enter');
    // A first key after the pointer may only resume the list.
    if (await waitShown(page, grabbed, 1500)) return true;
  }
  return false;
}

// Hovers an edit action and presses OK on it.
async function activate(page: Page, selector: string, opened: string): Promise<void> {
  const el = page.locator(selector).first();
  if (!await el.isVisible().catch(() => false)) return;
  await hover(el);
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press('Enter');
    if (await waitShown(page, opened, 1500)) return;
  }
}

async function enterBrowse(page: Page): Promise<void> {
  if (!await toBrowse(page)) return;
  // Gives the list the keys, which the tab click left deferred.
  await clickAt(page, '#view-channels .group-item[data-key="g:builtin:all"]', 1000);
}

async function enterFavorites(page: Page): Promise<void> {
  if (!await toBrowse(page)) return;
  if (!await clickAt(page, '#view-channels .group-item[data-group="builtin:favorites"]', 1000)) return;
  if (!await waitShown(page, '#view-channels [data-favorite-manage]', 2000)) return;
  if (await clickAt(page, '#view-channels [data-favorite-manage]', 2000)) await waitShown(page, MANAGING);
}

async function enterRename(page: Page): Promise<void> {
  if (!await grabFirst(page)) return;
  if (!await clickAt(page, '#view-channels [data-edit-action="blue"]', 2000)) await pressRemote(page, 'Blue');
  await waitShown(page, `${EDITING} .channel-main .edit-text-input`);
}

async function enterGroupPicker(page: Page): Promise<boolean> {
  if (!await openLive(page)) return false;
  await closeLeftOpen(page, GROUP_LIST);
  if (await shown(page, GROUP_LIST)) return true;
  if (!await grabFirst(page)) return false;
  if (!await clickAt(page, '#view-channels [data-edit-action="red"]', 2000)) await pressRemote(page, 'Red');
  return waitShown(page, GROUP_LIST);
}

async function enterNewGroup(page: Page): Promise<void> {
  if (!await enterGroupPicker(page)) return;
  await activate(page, `${GROUP_LIST} [data-group-choice="new"]`, `${GROUP_PICKER} .edit-text-input`);
}

async function enterGuidePicker(page: Page): Promise<void> {
  if (!await grabFirst(page)) return;
  await activate(page, '#view-channels [data-epg-action]', '#view-channels .epg-mapping-picker');
}

async function enterGuideOffset(page: Page): Promise<void> {
  if (!await grabFirst(page)) return;
  await activate(page, '#view-channels [data-epg-offset-action]', '#view-channels .epg-offset-picker');
}

// The edit toolbar folds its EPG actions into a menu where its labels
// overflow, as Russian does at text size 150.
async function seedFoldedToolbar(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('iptv_locale', JSON.stringify('ru'));
    localStorage.setItem('iptv_text_size', JSON.stringify('150'));
  });
}

async function enterEpgMenu(page: Page): Promise<void> {
  if (await shown(page, EPG_MENU)) return;
  if (!await openLive(page)) return;
  await closeLeftOpen(page);
  if (!await shown(page, EDITING)) {
    await clickAt(page, '#view-channels .group-item[data-key="g:builtin:all"]', 1000);
    await pressRemote(page, 'Yellow');
    if (!await waitShown(page, EDITING)) return;
  }
  await activate(page, '#view-channels [data-epg-menu]', EPG_MENU);
}

async function enterLiveCategoryAccounts(page: Page): Promise<void> {
  if (!await shown(page, '.live-category-picker')) await enterLiveCategories(page);
  await activate(page, '.live-category-picker [data-live-category-avatar]', '.live-category-picker .account-menu-item');
}

const EDIT_OVERLAY: Pick<Surface, 'from' | 'needs' | 'avoid'> = {
  from: TAB_BAR,
  needs: [],
  // Done leaves edit mode, and every overlay with it.
  avoid: [DONE_EDITING],
};

export const liveFuzzSurfaces: Record<string, Surface> = {
  'channel-editor': {
    scope: 'live.channels:edit',
    shows: '#view-channels .channel-view.editing',
    from: TAB_BAR, needs: [], enter: enterChannelEditor, variants: ['live', 'settings'],
    // Tidy up's review and its Find with AI confirmation are families of their own.
    avoid: [TIDY],
    keys: ['Red', 'Green', 'Blue', 'Yellow'],
  },
  'live-tidy-prompt': {
    scope: 'prompt.channel-tidy',
    shows: TIDY_PROMPT,
    from: `${TIDY_REVIEW}, ${EDITING}, ${TAB_BAR}`,
    needs: [],
    // An AI for Find with AI in the review; the request count is never confirmed.
    seed: async (page) => { await routeFakeAi(page, () => ({ names: [], genres: [], same: [] })); },
    enter: enterTidyConfirm,
    avoid: [CONFIRM],
  },
  'live-tidy-review': {
    scope: 'prompt.channel-tidy-review',
    shows: TIDY_REVIEW,
    from: `${EDITING}, ${TAB_BAR}`,
    needs: [],
    // Names the rules clean, so the list scrolls and single decisions leave
    // suggestions to reopen.
    seed: async (page) => {
      const playlist = channelPlaylist(40, { name: (i) => `Ch ${i} HD` });
      await page.route('**/get.php*', (r) => r.fulfill({
        status: 200, contentType: 'application/x-mpegurl', body: playlist,
      }));
    },
    enter: enterTidy,
    // Applying every suggestion at once would leave little to review; Find
    // with AI is the confirmation's family.
    avoid: ['[data-review-all]', '[data-review-action]'],
  },
  'live-categories': {
    scope: 'prompt.live_categories',
    shows: '.live-category-picker',
    from: TAB_BAR, needs: ['live-categories', 'second-account'], enter: enterLiveCategories, avoid: [],
    keys: ['Red', 'Green', 'Yellow'],
  },
  'live-browse': {
    scope: 'live.channels:browse',
    shows: `${VIEW}:not(.editing):not(.favorite-managing)`,
    from: TAB_BAR, needs: [], enter: enterBrowse,
    // Edit mode and favorites management are their own families.
    avoid: ['[data-edit-channels]', '[data-favorite-manage]'],
    keys: ['Green'],
  },
  'live-favorites': {
    scope: 'live.channels:favorites',
    shows: MANAGING,
    from: TAB_BAR, needs: [],
    async seed(page) {
      await page.addInitScript((keys) => {
        localStorage.setItem('iptv_favorites', JSON.stringify(keys));
      }, Array.from({ length: 6 }, (_, i) => channelKey(channelUrl(i + 1))));
    },
    enter: enterFavorites,
    // Removing the selection empties the favorites the family manages, and
    // the pencil swaps management for edit mode.
    avoid: ['[data-favorite-action="red"]', '[data-edit-channels]'],
    keys: ['Blue', 'Yellow'],
  },
  'live-rename': {
    ...EDIT_OVERLAY,
    scope: 'live.channels:rename',
    shows: `${EDITING} .sidebar .edit-text-input, ${EDITING} .channel-main .edit-text-input`,
    enter: enterRename,
    text: { kind: 'fill', values: ['Ch A', 'Renamed 1', 'Ch 1', ''] },
  },
  'live-new-group': {
    ...EDIT_OVERLAY,
    scope: 'live.channels:new-group',
    shows: `${GROUP_PICKER} .edit-text-input`,
    enter: enterNewGroup,
    // An existing name only toasts; an empty one adds no group.
    text: { kind: 'fill', values: ['Group A', 'Group 1', 'New 2', ''] },
  },
  'live-group-picker': {
    ...EDIT_OVERLAY,
    scope: 'live.channels:group-picker',
    shows: GROUP_LIST,
    enter: async (page) => { await enterGroupPicker(page); },
  },
  'live-guide-picker': {
    ...EDIT_OVERLAY,
    scope: 'live.channels:guide-picker',
    shows: '#view-channels .epg-mapping-picker',
    enter: enterGuidePicker,
    text: { kind: 'fill', values: ['Ch 1', 'ch', 'zz', ''] },
  },
  'live-guide-offset': {
    ...EDIT_OVERLAY,
    scope: 'live.channels:guide-offset',
    shows: '#view-channels .epg-offset-picker',
    enter: enterGuideOffset,
  },
  'live-epg-menu': {
    ...EDIT_OVERLAY,
    scope: 'live.channels:epg-menu',
    shows: EPG_MENU,
    seed: seedFoldedToolbar,
    enter: enterEpgMenu,
  },
  'live-categories-accounts': {
    scope: 'prompt.live_categories.accounts',
    shows: '.live-category-picker .account-menu',
    from: `.live-category-picker, ${TAB_BAR}`,
    needs: ['live-categories', 'second-account'],
    enter: enterLiveCategoryAccounts,
    avoid: [],
  },
};
