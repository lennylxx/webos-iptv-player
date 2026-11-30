// A reminder as the TV app schedules it and the bundled service alerts it.

export const REMINDER_ALERT_METHOD = 'fireReminderAlert';

// The alert text format; the service falls back to English for any other.
export const REMINDER_COPY_VERSION = 1;

// What the app's Activity Manager callback sends the service.
export interface ReminderAlertRequest {
  copyVersion: number;
  title: string;
  channelName: string;
  channelKey: string;
  appId: string;
  alertTitle: string;
  alertMessage: string;
  watchLabel: string;
  cancelLabel: string;
}

const LAUNCH_KEY = 'reminderChannelKey';

// The launch params the alert's "Watch now" opens the app with.
export function reminderLaunchParams(channelKey: string): Record<string, string> {
  const params: Record<string, string> = {};
  params[LAUNCH_KEY] = channelKey;
  return params;
}

// The channel key in launch params, given as an object or a JSON string.
export function parseReminderChannelKey(raw: unknown): string | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (obj && typeof obj === 'object' && LAUNCH_KEY in obj) {
    const k = (obj as Record<string, unknown>)[LAUNCH_KEY];
    return typeof k === 'string' && k ? k : null;
  }
  return null;
}
