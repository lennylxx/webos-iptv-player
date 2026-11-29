import { expect, routeFakeAi, type Page } from '../helpers';
import { hover } from '../navigation-helpers';
import { CONFIRMATION, openTab, type Screen } from './shared';

const SETTINGS: Omit<Screen, 'name' | 'open' | 'scope'> = {
  root: '#view-settings',
  focusables: '[data-focusable]',
  columns: [['categories', '.settings-sidebar'], ['actions', '.settings-actions'], ['pane', '.settings-scroll']],
  tags: [['[data-settings-category]', 'data-settings-category'], ['[data-settings-target]', 'data-settings-target']],
  cross: [
    { from: 'categories', direction: 'right', to: 'pane', sameTag: true, why: 'Right enters the category shown' },
    { from: 'pane', direction: 'left', to: 'categories', sameTag: true, why: 'Left returns to the category of the control' },
    { from: 'actions', direction: 'left', to: 'categories', why: 'Left from Cancel returns to the category, as from the pane' },
  ],
  // Right from a category scrolled down to its end enters its first control,
  // above the pane's top.
  followScroll: true,
};

// Each category after General scrolled to the top of the pane, so its own
// controls are what is on screen.
const SETTINGS_CATEGORIES = ['sources', 'guide', 'appearance', 'playback', 'subtitles', 'ai', 'advanced', 'data'];

// A settings-style dropdown's open menu: its options in one column, which
// Left closes, leaving the keys on the trigger.
const dropdownMenu = (host: string): Omit<Screen, 'name' | 'scope' | 'open'> => ({
  root: `${host} .dropdown.open .dropdown-menu`,
  focusables: '.dropdown-option',
  columns: [],
  tags: [],
  cross: [],
});

async function openThemeEditor(page: Page): Promise<void> {
  await openTab(page, 'settings');
  await page.locator('#view-settings .settings-nav-item[data-settings-target="appearance"]').click();
  await page.locator('[data-theme-new]').click();
  await page.mouse.move(1, 1);
  await expect(page.locator('.theme-editor [data-color-seed="accent"]')).toHaveClass(/focused/);
}

export const settingsScreens: Screen[] = [
  {
    ...SETTINGS,
    name: 'Settings',
    scope: 'view.settings:pane',
    async open(page) {
      await openTab(page, 'settings');
      await expect(page.locator('#view-settings .settings-nav-item').first()).toBeVisible();
    },
  },
  ...SETTINGS_CATEGORIES.map((category): Screen => ({
    ...SETTINGS,
    name: `Settings ${category}`,
    scope: 'view.settings:pane',
    async open(page) {
      await openTab(page, 'settings');
      const item = page.locator(`#view-settings .settings-nav-item[data-settings-target="${category}"]`);
      await item.click();
      await expect(item).toHaveClass(/\bactive\b/);
      const pane = page.locator('#view-settings .settings-scroll');
      // Scrolled until the category heads the pane, or the pane can go no further.
      await expect.poll(() => pane.evaluate((el, id) => {
        const section = document.getElementById(`settings-${id}`)!;
        const atTop = Math.abs(section.getBoundingClientRect().top - el.getBoundingClientRect().top) <= 2;
        return atTop || el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
      }, category)).toBe(true);
      // The last category on to the end of the pane, as a wheel would, so
      // its last line shows above the actions bar.
      if (category === SETTINGS_CATEGORIES[SETTINGS_CATEGORIES.length - 1]) {
        await pane.evaluate((el) => { el.scrollTop = el.scrollHeight; });
        await expect.poll(() => pane.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 2)).toBe(true);
      }
    },
  })),
  {
    ...dropdownMenu('#view-settings'),
    name: 'Settings language menu',
    scope: 'view.settings:menu',
    // Left closes the menu back onto its trigger.
    closedBy: {
      keys: ['left'],
      closed: async (page) => await page.locator('#view-settings .dropdown.open').count() === 0,
    },
    async open(page) {
      if (!await page.locator('#view-settings').isVisible()) await openTab(page, 'settings');
      const dropdown = page.locator('#app-language');
      await hover(dropdown.locator('.dropdown-trigger'));
      await page.keyboard.press('Enter');
      await expect(dropdown).toHaveClass(/\bopen\b/);
      await expect(dropdown.locator('.dropdown-option.focused')).toHaveCount(1);
    },
  },
  {
    ...CONFIRMATION,
    name: 'AI program genres prompt',
    scope: 'prompt.settings',
    async seed(page) {
      await routeFakeAi(page, () => ({ items: [] }));
    },
    async open(page) {
      await openTab(page, 'settings');
      await page.locator('#view-settings .settings-nav-item[data-settings-target="ai"]').click();
      await page.locator('#ai-program-genres .toggle-option[data-value="on"]').click();
      await expect(page.locator('.confirmation-prompt .confirmation-title')).toHaveText('AI program genres');
      await expect(page.locator('.confirmation-prompt [data-confirm-action="confirm"]')).toBeEnabled();
      await page.mouse.move(1, 1);
      await expect(page.locator('.confirmation-prompt .focused')).toHaveCount(1);
    },
  },
  {
    name: 'Theme editor',
    scope: 'prompt.theme_editor_view:view',
    root: '.theme-editor-host',
    focusables: '[data-focusable]',
    columns: [['heading', '.theme-editor-heading'], ['list', '.theme-editor-list']],
    tags: [],
    cross: [],
    followScroll: true,
    open: openThemeEditor,
  },
  {
    ...dropdownMenu('.theme-editor-host'),
    name: 'Theme editor base menu',
    scope: 'prompt.theme_editor_view:menu',
    // As in Settings, Left closes the menu back onto its trigger.
    closedBy: {
      keys: ['left'],
      closed: async (page) => await page.locator('.theme-editor-host .dropdown.open').count() === 0,
    },
    async open(page) {
      if (!await page.locator('.theme-editor:not(.hidden)').isVisible()) await openThemeEditor(page);
      const dropdown = page.locator('#te-base');
      await hover(dropdown.locator('.dropdown-trigger'));
      await page.keyboard.press('Enter');
      await expect(dropdown).toHaveClass(/\bopen\b/);
      await expect(dropdown.locator('.dropdown-option.focused')).toHaveCount(1);
    },
  },
  {
    name: 'Theme color picker',
    scope: 'prompt.theme_color_picker',
    root: '.theme-color-picker',
    focusables: '[data-focusable]',
    columns: [['palette', '.theme-picker-grid'], ['fine', '.theme-picker-dialog']],
    tags: [],
    cross: [],
    async open(page) {
      await openThemeEditor(page);
      await page.keyboard.press('Enter');
      await expect(page.locator('.theme-color-picker .theme-picker-cell').first()).toHaveClass(/focused/);
    },
  },
  {
    name: 'Theme editor discard prompt',
    scope: 'prompt.theme_editor',
    root: '.confirmation-prompt:not(.hidden)',
    focusables: '[data-focusable]',
    columns: [],
    tags: [],
    cross: [],
    async open(page) {
      await openThemeEditor(page);
      // A change to discard, so Back asks first.
      await page.locator('#te-mode .toggle-option[data-value="light"]').click();
      await page.mouse.move(1, 1);
      await page.keyboard.press('Escape');
      await expect(page.locator('.confirmation-prompt:not(.hidden) .confirmation-title')).toHaveText('Discard changes?');
      await expect(page.locator('.confirmation-prompt:not(.hidden) .focused')).toHaveCount(1);
    },
  },
];
