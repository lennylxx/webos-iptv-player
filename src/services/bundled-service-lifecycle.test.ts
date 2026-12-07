// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LunaRequestOptions } from './luna';
import { BundledServiceLifecycle, type BundledServiceHost } from './bundled-service-lifecycle';

const { calls, order, setServicePort } = vi.hoisted(() => ({
  calls: [] as { method: string; options: LunaRequestOptions }[],
  order: [] as string[],
  setServicePort: vi.fn<(port: number | null) => void>(),
}));

vi.mock('./luna', () => ({
  isLunaAvailable: () => true,
  lunaRequest: (_uri: string, options: LunaRequestOptions) => {
    calls.push({ method: options.method ?? '', options });
    order.push(options.method ?? '');
    return { cancel: () => order.push('cancel ' + (options.method ?? '')) };
  },
}));
vi.mock('./service-http', () => ({ setServicePort }));
vi.mock('./reminder-service', () => ({
  ReminderService: { setDevMode: vi.fn(), reschedulePending: vi.fn() },
}));

function host(): BundledServiceHost {
  return {
    onBackground: vi.fn(() => { order.push('background'); }),
    onStop: vi.fn(() => { order.push('onStop'); }),
    onReady: vi.fn<BundledServiceHost['onReady']>(async () => {}),
    onSetupChanged: vi.fn(),
    onCompanionRequest: vi.fn(),
    onUploadsChanged: vi.fn(),
  };
}

let visibility: DocumentVisibilityState = 'visible';
const listeners: EventListenerOrEventListenerObject[] = [];
const methods = () => calls.map(call => call.method);
const reply = (method: string, response: Record<string, unknown>) =>
  calls.filter(call => call.method === method).pop()!.options.onSuccess!(response);
function setVisibility(state: DocumentVisibilityState): void {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('BundledServiceLifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    calls.length = 0;
    order.length = 0;
    setServicePort.mockClear();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const add = document.addEventListener.bind(document);
    vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
      if (type === 'visibilitychange' && listener) listeners.push(listener);
      add(type, listener, options);
    });
  });
  afterEach(() => {
    for (const listener of listeners.splice(0)) document.removeEventListener('visibilitychange', listener);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('flushes, drops its events, and stops the companion before it stops the service', async () => {
    const lifecycle = new BundledServiceLifecycle(host());
    const ready = lifecycle.init();
    reply('getDevMode', { devmode: false });
    await ready;
    lifecycle.bindVisibility();
    order.length = 0;
    setVisibility('hidden');
    expect(order).toEqual(['background', 'cancel serviceEvents', 'onStop', 'stop']);
    expect(setServicePort).toHaveBeenLastCalledWith(null);
  });

  it('asks for Developer Mode only until one query answers', async () => {
    const lifecycle = new BundledServiceLifecycle(host());
    const first = lifecycle.init();
    reply('getDevMode', { devmode: true });
    await first;
    await lifecycle.init();
    expect(methods().filter(method => method === 'getDevMode')).toHaveLength(1);
  });

  it('still initializes a start that answers after its timeout', async () => {
    const h = host();
    const lifecycle = new BundledServiceLifecycle(h);
    const started = lifecycle.start();
    vi.advanceTimersByTime(3000);
    await expect(started).resolves.toBe(false);
    reply('start', { running: true, port: 8080 });
    expect(setServicePort).toHaveBeenLastCalledWith(8080);
    expect(methods()).toContain('serviceEvents');
  });

  it('starts again once a start in flight settles after the app came back', async () => {
    const h = host();
    const lifecycle = new BundledServiceLifecycle(h);
    lifecycle.bindVisibility();
    const started = lifecycle.start();
    setVisibility('hidden');
    expect(h.onBackground).toHaveBeenCalled();
    expect(methods()).toEqual(['start', 'stop']);
    setVisibility('visible');
    expect(methods()).toEqual(['start', 'stop']);
    reply('start', { running: true, port: 8080 });
    await expect(started).resolves.toBe(true);
    vi.advanceTimersByTime(0);
    expect(methods()).toEqual(['start', 'stop', 'start']);
  });

  it('stops a service that only finished starting once the app was hidden', async () => {
    const h = host();
    const lifecycle = new BundledServiceLifecycle(h);
    const started = lifecycle.start();
    visibility = 'hidden';
    reply('start', { running: true, port: 8080 });
    await expect(started).resolves.toBe(false);
    expect(methods()).toEqual(['start', 'stop']);
    expect(setServicePort).toHaveBeenLastCalledWith(null);
  });

  it('hands each pushed event to the app', async () => {
    const h = host();
    const lifecycle = new BundledServiceLifecycle(h);
    const ready = lifecycle.init();
    reply('getDevMode', { devmode: false });
    await ready;
    expect(h.onReady).toHaveBeenCalled();
    reply('serviceEvents', { subscribed: true });
    reply('serviceEvents', { event: 'setup-changed' });
    reply('serviceEvents', { event: 'companion-request' });
    reply('serviceEvents', { event: 'uploads-changed' });
    expect(h.onSetupChanged).toHaveBeenCalledTimes(1);
    expect(h.onCompanionRequest).toHaveBeenCalledTimes(1);
    expect(h.onUploadsChanged).toHaveBeenCalledTimes(1);
  });
});
