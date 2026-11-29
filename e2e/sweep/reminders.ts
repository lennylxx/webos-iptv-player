import { expect, type Page } from '../helpers';
import { channelKey, CONFIRMATION, confirmationShown, openTab, type Screen } from './shared';

// The shared playlist's channels are http://host/<n>.m3u8.
const channel = (n: number) => ({ channelKey: channelKey(`http://host/${n}.m3u8`), channelName: `Ch ${n}` });

// Upcoming reminders over three days, so the manager groups them by day and
// its list scrolls.
async function seedReminders(page: Page): Promise<void> {
  const reminders = Array.from({ length: 12 }, (_, i) => ({ ...channel(i % 6 + 2), title: `Show ${i + 1}`, i }));
  await page.addInitScript((list) => {
    const now = Date.now();
    localStorage.setItem('iptv_reminders', JSON.stringify(list.map(({ i, ...r }) => {
      const startMs = now + 2 * 3600000 + i * 6 * 3600000;
      return { ...r, startMs, stopMs: startMs + 1800000 };
    })));
  }, reminders);
}

async function openReminders(page: Page): Promise<void> {
  await openTab(page, 'settings');
  await page.locator('#view-settings .settings-nav-item[data-settings-target="guide"]').click();
  await page.locator('#manage-reminders').click();
  await expect(page.locator('#view-reminders .reminder-manager-row').first()).toBeVisible();
}

export const reminderScreens: Screen[] = [
  {
    name: 'Reminder manager',
    scope: 'view.reminders',
    root: '#view-reminders',
    focusables: '[data-focusable]',
    columns: [],
    tags: [],
    cross: [],
    followScroll: true,
    seed: seedReminders,
    async open(page) {
      await openReminders(page);
      await page.mouse.move(1, 1);
    },
  },
  {
    name: 'Due reminder prompt',
    scope: 'prompt.reminder',
    root: '.reminder-prompt',
    focusables: '[data-focusable]',
    columns: [],
    tags: [],
    cross: [],
    async seed(page) {
      await page.addInitScript((r) => {
        const now = Date.now();
        localStorage.setItem('iptv_reminders', JSON.stringify([
          { ...r, title: 'Show 1', startMs: now - 60000, stopMs: now + 3600000 },
        ]));
      }, channel(2));
    },
    async open(page) {
      await page.goto('/');
      await expect(page.locator('.reminder-prompt:not(.hidden) .reminder-btn.focused')).toHaveCount(1);
    },
  },
  {
    ...CONFIRMATION,
    name: 'Reminder manager confirmation',
    scope: 'prompt.reminder_manager',
    seed: seedReminders,
    async open(page) {
      await openReminders(page);
      await page.locator('#view-reminders .reminder-manager-clear').click();
      await confirmationShown(page);
    },
  },
];
