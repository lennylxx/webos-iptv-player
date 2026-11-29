import type { Page } from '../helpers';
import { CONFIRM, clickAt, openSettings, TAB_BAR, waitShown, type Surface } from './shared';
import { enterReminders } from './reminders';

const THEME_EDITOR = '.theme-editor:not(.hidden)';
// The theme editor's own prompt: Back from a changed theme, or a new base
// over changed colors.
const THEME_PROMPT = '.confirmation-prompt:not(.hidden)';
// Saving adds a custom theme, and the third hides New for good.
const THEME_SAVE = '[data-theme-save]';

// A settings dropdown other than the language, by the category it sits in.
const SETTINGS_DROPDOWNS: Record<string, string> = {
  appearance: '#text-size',
  subtitles: '#os-pref-lang',
};

async function enterSettings(page: Page, category: string | undefined): Promise<void> {
  await openSettings(page, category ?? 'general');
}

async function enterConfirm(page: Page, from: string | undefined): Promise<void> {
  if (from === 'reminders') {
    await enterReminders(page, 'settings');
    if (!await clickAt(page, '.reminder-manager-clear')) return;
  } else if (!await openSettings(page, 'data') || !await clickAt(page, '#clear-recently-watched')) {
    return;
  }
  await waitShown(page, '.confirmation-prompt:not(.hidden)');
}

async function enterSettingsMenu(page: Page, category: string | undefined): Promise<void> {
  const target = category ?? 'appearance';
  const shown = await page.locator('#view-settings').isVisible();
  if (!(shown ? await clickAt(page, `[data-settings-target="${target}"]`) : await openSettings(page, target))) return;
  const dropdown = SETTINGS_DROPDOWNS[target];
  if (await clickAt(page, `${dropdown} .dropdown-trigger`)) await waitShown(page, `${dropdown}.open .dropdown-menu`);
}

async function openThemeEditor(page: Page): Promise<boolean> {
  return await openSettings(page, 'appearance') && await clickAt(page, '[data-theme-new]')
    && waitShown(page, `${THEME_EDITOR} [data-color-seed="accent"]`);
}

async function enterThemeEditor(page: Page): Promise<void> {
  await openThemeEditor(page);
}

async function enterThemeMenu(page: Page): Promise<void> {
  if (await openThemeEditor(page) && await clickAt(page, '#te-base .dropdown-trigger')) {
    await waitShown(page, '#te-base.open .dropdown-menu');
  }
}

async function enterThemePicker(page: Page): Promise<void> {
  if (await openThemeEditor(page) && await clickAt(page, `${THEME_EDITOR} [data-color-seed="accent"]`)) {
    await waitShown(page, '.theme-color-picker:not(.hidden)');
  }
}

async function enterThemeDiscard(page: Page): Promise<void> {
  // A change to discard, so Back asks first.
  if (!await openThemeEditor(page) || !await clickAt(page, '#te-mode .toggle-option:not(.active)')) return;
  await page.mouse.move(1, 1);
  await page.keyboard.press('Escape');
  await waitShown(page, THEME_PROMPT);
}

export const settingsFuzzSurfaces: Record<string, Surface> = {
  'settings': {
    scope: 'view.settings:pane',
    shows: '#view-settings',
    from: TAB_BAR, needs: [], enter: enterSettings,
    variants: ['general', 'sources', 'guide', 'appearance', 'playback', 'subtitles', 'advanced', 'data'],
    avoid: [],
  },
  'settings-menu': {
    scope: 'view.settings:menu',
    shows: '#view-settings .dropdown.open .dropdown-menu',
    from: `#view-settings, ${TAB_BAR}`,
    needs: [], enter: enterSettingsMenu, variants: Object.keys(SETTINGS_DROPDOWNS), avoid: [],
  },
  'confirm': {
    scope: { settings: 'prompt.settings', reminders: 'prompt.reminder_manager' },
    shows: '.confirmation-prompt:not(.hidden)',
    from: TAB_BAR, needs: ['reminders'], enter: enterConfirm, variants: ['settings', 'reminders'], avoid: [CONFIRM],
  },
  'theme-editor': {
    scope: 'prompt.theme_editor_view:view',
    shows: THEME_EDITOR,
    from: TAB_BAR,
    needs: [], enter: enterThemeEditor, avoid: [THEME_SAVE],
    text: { kind: 'fill', values: ['Theme 1', '', 'A long theme name for the field'] },
  },
  // The editor is a modal: off its menu, picker, or prompt the walk backs
  // out, and Back from a changed theme asks first. The prompt counts as on
  // the surface, so the walk can discard and enter again.
  'theme-menu': {
    scope: 'prompt.theme_editor_view:menu',
    shows: `${THEME_EDITOR} .dropdown.open .dropdown-menu, ${THEME_PROMPT}`,
    from: TAB_BAR,
    needs: [], enter: enterThemeMenu, avoid: [THEME_SAVE],
  },
  'theme-picker': {
    scope: 'prompt.theme_color_picker',
    shows: `.theme-color-picker:not(.hidden), ${THEME_PROMPT}`,
    from: TAB_BAR,
    needs: [], enter: enterThemePicker, avoid: [THEME_SAVE],
    text: { kind: 'fill', values: ['#336699', '123', 'zz', ''] },
  },
  // Cancel leaves the theme changed, so the walk's Back asks again.
  'theme-discard': {
    scope: 'prompt.theme_editor',
    shows: THEME_PROMPT,
    from: TAB_BAR,
    needs: [], enter: enterThemeDiscard, avoid: [CONFIRM],
  },
};
