// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Reminder } from '../types';

const { state, reminderMock, toastMock } = vi.hoisted(() => {
  const state = { reminders: [] as Reminder[] };
  return {
    state,
    reminderMock: {
      listManageable: vi.fn(() => state.reminders.slice()
        .sort((a, b) => a.startMs - b.startMs)),
      remove: vi.fn((channelKey: string, startMs: number) => {
        state.reminders = state.reminders
          .filter(r => r.channelKey !== channelKey || r.startMs !== startMs);
      }),
      clearAll: vi.fn(() => { state.reminders = []; }),
    },
    toastMock: vi.fn(),
  };
});

vi.mock('../services/reminder-service', () => ({ ReminderService: reminderMock }));
vi.mock('./toast', () => ({ showToast: toastMock }));

import { ReminderManager } from './reminder-manager';
import { setLocale } from '../i18n';
import { setDisplayTz } from '../utils/time';
import { Focus } from '../navigation/focus-scope';

const reminder = (over: Partial<Reminder> = {}): Reminder => ({
  channelKey: 'ch1',
  channelName: 'Alpha',
  title: 'Program A',
  startMs: 2000,
  stopMs: 5000,
  ...over,
});

let container: HTMLElement;
let onBack: Mock<() => void>;
let manager: ReminderManager;

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  state.reminders = [];
  vi.clearAllMocks();
  setLocale('en');
  setDisplayTz('device', null);
  document.body.innerHTML = '';
  container = document.createElement('div');
  document.body.appendChild(container);
  onBack = vi.fn<() => void>();
  manager = new ReminderManager(container, onBack);
  // The manager's scope owns the keys, as on the Reminders view.
  Focus.setBase(() => manager.focusScope);
});

// The scope paints the ring on its next reconcile.
function ringed(selector: string): HTMLElement | null {
  Focus.flush();
  return container.querySelector<HTMLElement>(`${selector}.focused`);
}

function click(selector: string): void {
  container.querySelector<HTMLElement>(selector)!
    .dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

afterEach(() => {
  Focus.setBase(() => null);
  Focus.uninstall();
});

describe('ReminderManager', () => {
  it('refreshes against the current time and refocuses when the focused row is gone', () => {
    state.reminders = [reminder(), reminder({ channelKey: 'ch2', startMs: 3000 })];
    manager.open(2000);
    expect(ringed('.reminder-manager-remove')?.dataset.key).toBe('remove:ch1|2000');

    vi.useFakeTimers();
    try {
      vi.setSystemTime(2500);
      state.reminders = state.reminders.filter(r => r.channelKey !== 'ch1');
      manager.refresh();
      expect(reminderMock.listManageable).toHaveBeenLastCalledWith(2500);
      expect(ringed('.reminder-manager-remove')?.dataset.key).toBe('remove:ch2|3000');
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders sorted upcoming reminders with escaped provider text', () => {
    state.reminders = [
      reminder({
        channelKey: 'ch2',
        channelName: '<img src=x onerror=alert(1)>',
        title: 'Later',
        startMs: 3000,
      }),
      reminder({ title: '<b>Earlier</b>', startMs: 2500 }),
    ];

    manager.open(2000);

    const rows = Array.from(container.querySelectorAll('.reminder-manager-row'));
    expect(rows[0].querySelector('.reminder-manager-program')?.textContent)
      .toBe('<b>Earlier</b>');
    expect(container.querySelector('img')).toBeNull();
  });

  it('shows the empty state and focuses Back when no reminders exist', () => {
    manager.open(2000);

    expect(container.querySelector('.reminder-manager-empty p')?.textContent)
      .toBe('No upcoming reminders.');
    expect(container.querySelector('.reminder-manager-empty-hint')?.textContent)
      .toBe('To set a reminder, select an upcoming program in the Guide.');
    expect(ringed('.reminder-manager-back')).not.toBeNull();
  });

  it('groups reminders under Today and Tomorrow date rails', () => {
    state.reminders = [
      reminder({ startMs: 3000 }),
      reminder({ channelKey: 'ch2', startMs: 24 * 60 * 60 * 1000 + 3000 }),
    ];

    manager.open(2000);

    const labels = Array.from(container.querySelectorAll('.reminder-day-label strong'))
      .map(label => label.textContent);
    expect(labels).toEqual(['Today', 'Tomorrow']);
    expect(container.querySelectorAll('.reminder-day-group')).toHaveLength(2);
  });

  it('formats date rails with the selected app locale', () => {
    setLocale('zh-CN');
    const startMs = new Date(2030, 0, 5, 12).getTime();
    state.reminders = [reminder({ startMs })];

    manager.open(new Date(2030, 0, 1, 12).getTime());

    expect(container.querySelector('.reminder-day-label strong')?.textContent)
      .toBe('周六');
  });

  it('formats day groups and times in the selected EPG timezone', () => {
    setDisplayTz('feed', 120);
    const startMs = Date.UTC(1970, 0, 3, 23, 5);
    state.reminders = [reminder({ startMs })];

    manager.open(Date.UTC(1970, 0, 1, 12));

    expect(container.querySelector('.reminder-day-label strong')?.textContent)
      .toBe('Sun');
    expect(container.querySelector('.reminder-day-label span')?.textContent)
      .toBe('01/04');
    expect(container.querySelector('.reminder-manager-time')?.textContent?.trim())
      .toBe('01:05');
  });

  it('removes one reminder and focuses the next available row', () => {
    state.reminders = [
      reminder({ channelKey: 'ch1', startMs: 3000 }),
      reminder({ channelKey: 'ch2', startMs: 4000 }),
      reminder({ channelKey: 'ch3', startMs: 5000 }),
    ];
    manager.open(2000);

    click('.reminder-manager-remove');

    expect(reminderMock.remove).toHaveBeenCalledWith('ch1', 3000);
    expect(ringed('.reminder-manager-remove')?.dataset.channelKey).toBe('ch2');
    expect(toastMock).toHaveBeenCalledWith('Reminder removed');
  });

  it('focuses Back after removing the final reminder', () => {
    state.reminders = [reminder({ startMs: 3000 })];
    manager.open(2000);

    click('.reminder-manager-remove');

    expect(ringed('.reminder-manager-back')).not.toBeNull();
  });

  it('requires confirmation before clearing every reminder', () => {
    state.reminders = [reminder({ startMs: 3000 })];
    manager.open(2000);
    click('.reminder-manager-clear');

    manager.handleAction('select');
    expect(reminderMock.clearAll).not.toHaveBeenCalled();

    click('.reminder-manager-clear');
    manager.handleAction('left');
    manager.handleAction('select');

    expect(reminderMock.clearAll).toHaveBeenCalledOnce();
    expect(container.querySelector('.reminder-manager-empty')).not.toBeNull();
    expect(toastMock).toHaveBeenCalledWith('All reminders cleared');
  });

  it('keeps Left/Right on their own line between the header and the rows', () => {
    state.reminders = [
      reminder({ channelKey: 'ch1', startMs: 3000 }),
      reminder({ channelKey: 'ch2', startMs: 4000 }),
    ];
    manager.open(2000);
    const [first, second] = Array.from(container.querySelectorAll('.reminder-manager-remove'));
    const tops = new Map<Element | null, number>([
      [container.querySelector('.reminder-manager-back'), 0],
      [container.querySelector('.reminder-manager-clear'), 0],
      [first, 100],
      [second, 150],
    ]);
    const lefts = new Map<Element | null, number>([
      [container.querySelector('.reminder-manager-clear'), 200],
      [first, 400],
      [second, 400],
    ]);
    const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const top = tops.get(this);
      return top === undefined ? new DOMRect(0, 0, 0, 0) : new DOMRect(lefts.get(this) ?? 0, top, 100, 40);
    });
    try {
      manager.handleAction('down');
      manager.handleAction('left');
      expect(ringed('.reminder-manager-remove')?.dataset.channelKey).toBe('ch2');
      manager.handleAction('up');
      manager.handleAction('up');
      expect(ringed('.reminder-manager-clear')).not.toBeNull();
      manager.handleAction('right');
      expect(ringed('.reminder-manager-clear')).not.toBeNull();
      manager.handleAction('down');
      expect(ringed('.reminder-manager-remove')?.dataset.channelKey).toBe('ch1');
    } finally {
      rects.mockRestore();
    }
  });

  it('returns through the Back control', () => {
    manager.open(2000);
    manager.handleAction('back');
    expect(onBack).toHaveBeenCalledOnce();
  });
});
