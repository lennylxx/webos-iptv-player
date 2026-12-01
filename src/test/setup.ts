import { beforeEach, vi } from 'vitest';
import { DEFAULT_LOCALE, setLocale } from '../i18n';

// vi.waitFor polls every 50ms by default, so a condition that settles a few
// ticks later costs a test 50ms; poll often instead.
type WaitFor = typeof vi.waitFor;
const waitFor: WaitFor = vi.waitFor.bind(vi);
vi.waitFor = ((callback, options) => waitFor(callback, typeof options === 'number'
  ? { timeout: options, interval: 2 }
  : { interval: 2, ...options })) as WaitFor;

beforeEach(() => {
  setLocale(DEFAULT_LOCALE);
});
