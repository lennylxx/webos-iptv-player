import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as nodeUrl from 'url';
import { stalkerRequest, type StalkerRequestInput, type StalkerResult } from './client';

// A portal like the real ones: tens of thousands of channels, an answer past
// the 32 MB the service once read as one text.
const COUNT = 50000;
const PADDING = 'x'.repeat(700);
const OLD_CAP_BYTES = 32 * 1024 * 1024;

interface Page {
  channels: Array<{ id: string }>;
  total: number;
  nextOffset: number | null;
}

let server: http.Server;
let base = '';
let served = 0;

function json(res: http.ServerResponse, js: unknown): void {
  res.end(JSON.stringify({ js: js }));
}

function streamChannels(res: http.ServerResponse): void {
  res.write('{"js":{"data":[');
  let next = 1;
  const more = (): void => {
    let out = '';
    for (let n = 0; n < 1000 && next <= COUNT; n++, next++) {
      out += (next > 1 ? ',' : '') + JSON.stringify({
        id: String(next),
        name: 'Ch ' + String(next) + ' ' + PADDING,
        number: String(next),
        cmd: 'ffmpeg http://localhost/ch/' + String(next),
        tv_genre_id: '1',
      });
    }
    served += out.length;
    res.write(out);
    if (next <= COUNT) setImmediate(more);
    else res.end('],"total_items":' + String(COUNT) + '}}');
  };
  more();
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const parsed = nodeUrl.parse(req.url || '', true);
    const action = String(parsed.query.action || '');
    if (parsed.pathname !== '/server/load.php') {
      res.statusCode = 404;
      res.end();
    } else if (action === 'handshake') json(res, { token: 'tok' });
    else if (action === 'get_profile') json(res, { id: 1 });
    else if (action === 'get_genres') json(res, [{ id: '1', title: 'News' }]);
    else if (action === 'get_all_channels') streamChannels(res);
    else json(res, []);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
  base = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port);
});

afterAll(() => {
  server.close();
});

function run(input: StalkerRequestInput): Promise<StalkerResult> {
  return new Promise((resolve) => { stalkerRequest(input, resolve); });
}

function page(result: StalkerResult): Page {
  expect(result.returnValue).toBe(true);
  return result as unknown as Page;
}

describe('a catalog far bigger than one text the service can hold', () => {
  it('reads every channel and pages them to the app', async () => {
    const mac = '00:1A:79:00:02:01';
    const portalUrl = base + '/c/';
    const first = page(await run({ portalUrl: portalUrl, mac: mac, op: 'catalog' }));
    expect(served).toBeGreaterThan(OLD_CAP_BYTES);
    expect(first.total).toBe(COUNT);
    expect(first.channels[0].id).toBe('1');

    const ids: string[] = first.channels.map(channel => channel.id);
    let next = first.nextOffset;
    while (next !== null) {
      const more = page(await run({ portalUrl: portalUrl, mac: mac, op: 'catalog', offset: next }));
      for (const channel of more.channels) ids.push(channel.id);
      next = more.nextOffset;
    }
    expect(ids).toHaveLength(COUNT);
    expect(ids[COUNT - 1]).toBe(String(COUNT));
    expect(new Set(ids).size).toBe(COUNT);
  }, 120000);
});
