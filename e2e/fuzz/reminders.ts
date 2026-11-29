import type { Page } from '../helpers';
import { CONFIRM, TAB_BAR, clickAt, openSettings, openTab, waitShown, type Surface } from './shared';

export async function enterReminders(page: Page, from: string | undefined): Promise<void> {
  const opened = from === 'epg'
    ? await openTab(page, 'epg') && await clickAt(page, '.epg-reminder-entry')
    : await openSettings(page, 'guide') && await clickAt(page, '#manage-reminders');
  if (opened) await waitShown(page, '#view-reminders');
}

// The app scans for due reminders when it becomes visible; once the walk has
// answered them all, a reload stores them again.
async function enterReminderPrompt(page: Page): Promise<void> {
  const prompt = '.reminder-prompt:not(.hidden)';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  if (await waitShown(page, prompt, 1000)) return;
  await page.reload();
  await waitShown(page, '#view-channels [data-list-position="0"]', 10_000);
  await waitShown(page, prompt);
}

export const reminderFuzzSurfaces: Record<string, Surface> = {
  'reminders': {
    scope: 'view.reminders',
    shows: '#view-reminders',
    from: TAB_BAR, needs: ['reminders'], enter: enterReminders, variants: ['settings', 'epg'], avoid: [CONFIRM],
  },
  'reminder-prompt': {
    scope: 'prompt.reminder',
    shows: '.reminder-prompt:not(.hidden)',
    from: 'body', needs: ['due-reminders'], enter: enterReminderPrompt, avoid: [],
  },
};
