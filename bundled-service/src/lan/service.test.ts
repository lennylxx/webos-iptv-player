import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as net from 'net';
import { registerLanService } from './service';

type Msg = { respond: (r: unknown) => void; isSubscription?: boolean };

function fakeService() {
  const handlers: Record<string, (msg: Msg) => void> = {};
  const cancels: Record<string, ((msg: Msg) => void) | undefined> = {};
  const service = {
    register: (method: string, handler: (msg: Msg) => void, onCancel?: (msg: Msg) => void) => {
      handlers[method] = handler;
      cancels[method] = onCancel;
    },
    activityManager: {
      create: (_name: string, callback: (activity: unknown) => void) => callback({}),
      complete: (_activity: unknown, callback: () => void) => callback(),
    },
  };
  const call = (method: string): Promise<Record<string, unknown>> =>
    new Promise(resolve => handlers[method]({ respond: r => resolve(r as Record<string, unknown>) }));
  // Returns what webos-service does once the client drops the subscription.
  const subscribe = (): (() => void) => {
    const msg: Msg = { respond: () => {}, isSubscription: true };
    handlers.serviceEvents(msg);
    return () => cancels.serviceEvents?.(msg);
  };
  return { service, call, subscribe };
}

describe('registerLanService', () => {
  let dataDir = '';

  const held: net.Server[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(held.splice(0).map(s => new Promise(resolve => s.close(resolve))));
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // A port some other process holds, as the bind would find it.
  async function takenPort(): Promise<number> {
    const s = net.createServer();
    held.push(s);
    await new Promise<void>(resolve => s.listen(0, '0.0.0.0', resolve));
    return (s.address() as net.AddressInfo).port;
  }

  async function freePort(): Promise<number> {
    const s = net.createServer();
    await new Promise<void>(resolve => s.listen(0, '0.0.0.0', resolve));
    const port = (s.address() as net.AddressInfo).port;
    await new Promise(resolve => s.close(resolve));
    return port;
  }

  const tokenAt = async (port: unknown): Promise<string> => {
    const info = await (await fetch(`http://127.0.0.1:${String(port)}/info`)).json() as { setupUrl: string };
    return new URL(info.setupUrl).searchParams.get('token')!;
  };

  it('binds the first free preferred port, then an OS-picked one', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-svc-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const first = await takenPort();
    const second = await takenPort();
    const third = await freePort();
    const { service, call } = fakeService();
    registerLanService(service, dataDir, undefined, [first, second, third]);
    try {
      expect((await call('start')).port).toBe(third);
      const logged = log.mock.calls.map(args => args.join(' '));
      expect(logged.some(line => line.includes(`event=lan.port_taken port=${first}`))).toBe(true);
      expect(logged.some(line => line.includes(`event=lan.port_taken port=${second}`))).toBe(true);
    } finally {
      await call('stop');
    }

    const all = fakeService();
    registerLanService(all.service, dataDir, undefined, [first, second]);
    try {
      const port = (await all.call('start')).port as number;
      expect(port).toBeGreaterThan(0);
      expect([first, second]).not.toContain(port);
    } finally {
      await all.call('stop');
    }
  });

  it('rebinds the port it had over a preferred port freed since, keeping open phone pages paired', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-svc-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const first = await takenPort();
    const second = await freePort();
    const { service, call } = fakeService();
    registerLanService(service, dataDir, undefined, [first, second]);
    expect((await call('start')).port).toBe(second);
    await call('stop');
    await Promise.all(held.splice(0).map(s => new Promise(resolve => s.close(resolve))));
    try {
      expect((await call('start')).port).toBe(second);
    } finally {
      await call('stop');
    }
  });

  it('rebinds the port it had after the service process restarts', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-svc-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const first = await takenPort();
    const second = await freePort();
    const before = fakeService();
    registerLanService(before.service, dataDir, undefined, [first, second]);
    expect((await before.call('start')).port).toBe(second);
    await before.call('stop');
    await Promise.all(held.splice(0).map(s => new Promise(resolve => s.close(resolve))));

    const after = fakeService();
    registerLanService(after.service, dataDir, undefined, [first, second]);
    try {
      expect((await after.call('start')).port).toBe(second);
    } finally {
      await after.call('stop');
    }
  });

  it('moves past a preferred port that fails for any reason', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-svc-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const free = await freePort();
    const { service, call } = fakeService();
    registerLanService(service, dataDir, undefined, [70000, free]);
    try {
      expect((await call('start')).port).toBe(free);
    } finally {
      await call('stop');
    }
  });

  it('closes a server whose bind finishes after the app stopped it', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-svc-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const port = await freePort();
    const { service, call } = fakeService();
    registerLanService(service, dataDir, undefined, [port]);
    const started = call('start');
    await call('stop');
    expect((await started).running).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 50));
    const refused = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => { socket.destroy(); resolve(false); });
      socket.once('error', () => resolve(true));
    });
    expect(refused).toBe(true);
  });

  it('closes the port once an app that sent no stop is gone', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-svc-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { service, call, subscribe } = fakeService();
    registerLanService(service, dataDir, undefined, []);
    const port = (await call('start')).port;
    const close = subscribe();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      close();
      vi.advanceTimersByTime(9_999);
      expect(await call('heartbeat')).toEqual({ running: true, port });
      vi.advanceTimersByTime(1);
      expect(await call('heartbeat')).toEqual({ running: false, port: null });
      expect(log.mock.calls.flat().join(' ')).toContain('event=lan.idle_stop');
    } finally {
      vi.useRealTimers();
      await call('stop');
    }
  });

  it.each([
    ['a reload subscribes again', (svc: ReturnType<typeof fakeService>, close: () => void) => {
      close();
      svc.subscribe();
    }],
    ['a reload ends the old subscription after the new one', (svc: ReturnType<typeof fakeService>, close: () => void) => {
      svc.subscribe();
      close();
    }],
    ['a reload has only started the server so far', (svc: ReturnType<typeof fakeService>, close: () => void) => {
      close();
      void svc.call('start');
    }],
  ])('keeps the port when %s', async (_label, reload) => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-svc-'));
    const svc = fakeService();
    registerLanService(svc.service, dataDir, undefined, []);
    const port = (await svc.call('start')).port;
    const close = svc.subscribe();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      reload(svc, close);
      vi.advanceTimersByTime(60_000);
      expect(await svc.call('heartbeat')).toEqual({ running: true, port });
    } finally {
      vi.useRealTimers();
      await svc.call('stop');
    }
  });

  it('keeps the setup token when the service process restarts', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-svc-'));
    const before = fakeService();
    registerLanService(before.service, dataDir, undefined, []);
    const token = await tokenAt((await before.call('start')).port);
    await before.call('stop');

    const after = fakeService();
    registerLanService(after.service, dataDir, undefined, []);
    try {
      expect(await tokenAt((await after.call('start')).port)).toBe(token);
    } finally {
      await after.call('stop');
    }
  });

  it('keeps the port and setup token across stop and start, so an open phone page reconnects', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-svc-'));
    const { service, call } = fakeService();
    registerLanService(service, dataDir, undefined, []);

    const first = await call('start');
    const token = await tokenAt(first.port);
    await call('stop');
    const second = await call('start');
    try {
      expect(second.port).toBe(first.port);
      expect(await tokenAt(second.port)).toBe(token);
    } finally {
      await call('stop');
    }
  });
});
