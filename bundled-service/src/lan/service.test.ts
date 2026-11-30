import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { registerLanService } from './service';

type Msg = { respond: (r: unknown) => void; isSubscription?: boolean };

function fakeService() {
  const handlers: Record<string, (msg: Msg) => void> = {};
  const service = {
    register: (method: string, handler: (msg: Msg) => void) => { handlers[method] = handler; },
    activityManager: {
      create: (_name: string, callback: (activity: unknown) => void) => callback({}),
      complete: (_activity: unknown, callback: () => void) => callback(),
    },
  };
  const call = (method: string): Promise<Record<string, unknown>> =>
    new Promise(resolve => handlers[method]({ respond: r => resolve(r as Record<string, unknown>) }));
  return { service, call };
}

describe('registerLanService', () => {
  let dataDir = '';

  afterEach(() => {
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('keeps the port and setup token across stop and start, so an open phone page reconnects', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-svc-'));
    const { service, call } = fakeService();
    registerLanService(service, dataDir);
    const tokenAt = async (port: unknown): Promise<string> => {
      const info = await (await fetch(`http://127.0.0.1:${String(port)}/info`)).json() as { setupUrl: string };
      return new URL(info.setupUrl).searchParams.get('token')!;
    };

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
