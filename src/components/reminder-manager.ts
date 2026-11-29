import type { Action, Reminder } from '../types';
import { SpatialNav } from '../navigation/spatial-nav';
import { Focus, type FocusScope } from '../navigation/focus-scope';
import { ReminderService } from '../services/reminder-service';
import { html, raw } from '../utils/dom';
import { morph } from '../utils/morph';
import { t } from '../i18n';
import {
  addDisplayDays,
  displayDayKey,
  formatDayLabel,
  formatTime,
} from '../utils/time';
import { showToast } from './toast';
import { ConfirmationPrompt } from './confirmation-prompt';
import { BACK_ICON, CLOCK_ICON, REMOVE_ICON, TRASH_ICON } from './icons';

interface ReminderDayGroup {
  key: string;
  label: string;
  date: string;
  reminders: Reminder[];
}

export class ReminderManager {
  private nav: SpatialNav;
  readonly focusScope: FocusScope;
  private confirmationPrompt = new ConfirmationPrompt('prompt.reminder_manager');
  private now = Date.now();

  constructor(
    private container: HTMLElement,
    private onBack: () => void,
  ) {
    this.focusScope = Focus.register({
      id: 'view.reminders',
      root: container,
      leaveFor: { up: 'tabbar' },
      defaultKey: () => {
        const el = this.nav.focused;
        return el && this.container.contains(el) ? el.dataset.key ?? null : null;
      },
    });
    this.nav = new SpatialNav(container, undefined, { scope: this.focusScope });
    this.container.setAttribute('data-self-activate', '');
    this.container.addEventListener('click', (event: MouseEvent) => {
      const control = (event.target as HTMLElement).closest<HTMLElement>('[data-focusable]');
      if (!control) return;
      this.nav.focus(control, 'pointer');
      this.activate(control);
    });
  }

  open(now = Date.now()): void {
    this.now = now;
    this.render();
    this.focusFirst();
  }

  // Reminders whose channels a finished load brought in or dropped.
  refresh(now = Date.now()): void {
    this.now = now;
    this.render();
    const focused = this.nav.focused;
    if (!focused || !this.container.contains(focused)) this.focusFirst();
  }

  dismissPrompt(): void {
    this.confirmationPrompt.hide();
  }

  handleAction(action: Action): void {
    if (this.confirmationPrompt.visible) {
      this.confirmationPrompt.handleAction(action);
      return;
    }
    if (action === 'back') {
      this.onBack();
    } else if (action === 'select' && this.nav.focused) {
      this.activate(this.nav.focused);
    } else if (action === 'up' || action === 'down' || action === 'left' || action === 'right') {
      this.nav.move(action);
    }
  }

  private reminders(): Reminder[] {
    return ReminderService.listManageable(this.now);
  }

  private render(): void {
    const reminders = this.reminders();
    const groups = this.groupByDay(reminders);
    morph(this.container, html`
      <div class="reminder-manager-view">
        <header class="reminder-manager-hero">
          <div class="reminder-manager-actions" data-nav-container
               data-nav-leave-left="" data-nav-leave-right="">
            <button class="reminder-manager-back" data-focusable data-key="back"
                    data-reminder-action="back">
              <span class="reminder-manager-button-icon">${raw(BACK_ICON)}</span>
              <span>${t('common.back')}</span>
            </button>
            ${reminders.length
              ? html`<button class="reminder-manager-clear" data-focusable data-key="clear"
                             data-reminder-action="clear">
                       <span class="reminder-manager-button-icon">${raw(TRASH_ICON)}</span>
                       <span>${t('reminderManager.clearAll')}</span>
                     </button>`
              : ''}
          </div>
          <div class="reminder-manager-heading">
            <div>
              <h1>${t('reminderManager.title')}</h1>
              <p>${t('reminderManager.summary', { count: reminders.length })}</p>
            </div>
          </div>
        </header>
        ${reminders.length
          ? html`
            <div class="reminder-manager-list" data-nav-container
                 data-nav-leave-left="" data-nav-leave-right="">
              ${groups.map(group => this.reminderGroup(group))}
            </div>`
          : html`
            <div class="reminder-manager-empty">
              <p>${t('reminderManager.empty')}</p>
              <p class="reminder-manager-empty-hint">${t('reminderManager.emptyHint')}</p>
            </div>`}
      </div>
    `);
  }

  private groupByDay(reminders: Reminder[]): ReminderDayGroup[] {
    const now = new Date(this.now);
    const todayKey = displayDayKey(now);
    const tomorrowKey = displayDayKey(addDisplayDays(now, 1));
    const groups: ReminderDayGroup[] = [];
    for (const reminder of reminders) {
      const start = new Date(reminder.startMs);
      const key = displayDayKey(start);
      let group = groups[groups.length - 1];
      if (group?.key !== key) {
        const formatted = formatDayLabel(start);
        const label = key === todayKey
          ? t('common.today')
          : key === tomorrowKey
            ? t('common.tomorrow')
            : formatted.weekday;
        group = {
          key,
          label,
          date: formatted.date,
          reminders: [],
        };
        groups.push(group);
      }
      group.reminders.push(reminder);
    }
    return groups;
  }

  private reminderGroup(group: ReminderDayGroup) {
    return html`
      <section class="reminder-day-group" data-key="${group.key}">
        <div class="reminder-day-heading">
          <div class="reminder-day-label">
            <strong>${group.label}</strong>
            <span>${group.date}</span>
          </div>
          <div class="reminder-day-line"></div>
        </div>
        <div class="reminder-day-cards">
          ${group.reminders.map(reminder => this.reminderRow(reminder))}
        </div>
      </section>
    `;
  }

  private reminderRow(reminder: Reminder) {
    const start = new Date(reminder.startMs);
    return html`
      <div class="reminder-manager-row" data-key="${reminder.channelKey}|${reminder.startMs}">
        <time class="reminder-manager-time" datetime="${new Date(reminder.startMs).toISOString()}">
          <span class="reminder-manager-time-icon">${raw(CLOCK_ICON)}</span>
          <span>${formatTime(start)}</span>
        </time>
        <div class="reminder-manager-details">
          <div class="reminder-manager-program">${reminder.title}</div>
          <div class="reminder-manager-channel">${reminder.channelName}</div>
        </div>
        <button class="reminder-manager-remove" data-focusable
                data-key="remove:${reminder.channelKey}|${reminder.startMs}"
                data-reminder-action="remove" data-channel-key="${reminder.channelKey}"
                data-start-ms="${reminder.startMs}">
          <span class="reminder-manager-button-icon">${raw(REMOVE_ICON)}</span>
          <span>${t('common.remove')}</span>
        </button>
      </div>
    `;
  }

  private activate(control: HTMLElement): void {
    switch (control.dataset.reminderAction) {
      case 'back':
        this.onBack();
        break;
      case 'remove':
        this.remove(control);
        break;
      case 'clear':
        this.confirmClearAll();
        break;
    }
  }

  private remove(control: HTMLElement): void {
    const buttons = Array.from(
      this.container.querySelectorAll<HTMLElement>('.reminder-manager-remove'),
    );
    const index = buttons.indexOf(control);
    ReminderService.remove(control.dataset.channelKey!, Number(control.dataset.startMs));
    this.render();
    const remaining = Array.from(
      this.container.querySelectorAll<HTMLElement>('.reminder-manager-remove'),
    );
    this.nav.focus(remaining[Math.min(index, remaining.length - 1)]
      ?? this.container.querySelector<HTMLElement>('.reminder-manager-back'));
    showToast(t('reminderManager.removed'));
  }

  private confirmClearAll(): void {
    this.confirmationPrompt.show({
      title: t('reminderManager.clearTitle'),
      message: t('reminderManager.clearMessage'),
      confirmLabel: t('common.clear'),
      cancelLabel: t('common.cancel'),
      onConfirm: () => {
        ReminderService.clearAll();
        this.render();
        this.nav.focus(
          this.container.querySelector<HTMLElement>('.reminder-manager-back'),
        );
        showToast(t('reminderManager.cleared'));
      },
      onCancel: () => {},
    });
  }

  private focusFirst(): void {
    this.nav.focus(
      this.container.querySelector<HTMLElement>('.reminder-manager-remove')
      ?? this.container.querySelector<HTMLElement>('.reminder-manager-back'),
    );
  }
}
