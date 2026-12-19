import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as nodeUrl from 'url';
import { CATALOG_PAGE_SIZE, stalkerRequest, type StalkerRequestInput, type StalkerResult } from './client';
import type { LunaFailure } from '../luna-reply';

interface Page {
  genres: unknown[];
  channels: Array<{ id: string }>;
  total: number;
  nextOffset: number | null;
}

let server: http.Server;
let base = '';
// How many channels the fake portal lists, and how often it was asked for the list.
let channelCount = 0;
let listRequests = 0;
let macCounter = 0x40;

function json(res: http.ServerResponse, js: unknown): void {
  res.end(JSON.stringify({ js: js }));
}

function handle(req: http.IncomingMessage, res: http.ServerResponse): void {
  const parsed = nodeUrl.parse(req.url || '', true);
  const action = String(parsed.query.action || '');
  if (parsed.pathname !== '/server/load.php') {
    res.statusCode = 404;
    res.end('not found');
  } else if (action === 'handshake') json(res, { token: 'tok' });
  else if (action === 'get_profile') json(res, { id: 1 });
  else if (action === 'get_genres') json(res, [{ id: '1', title: 'News' }]);
  else if (action === 'get_all_channels') {
    listRequests++;
    const data: unknown[] = [];
    for (let i = 1; i <= channelCount; i++) {
      data.push({ id: String(i), name: 'Ch ' + String(i), number: String(i), cmd: 'ffmpeg http://localhost/ch/' + String(i), tv_genre_id: '1' });
    }
    json(res, { data: data });
  } else json(res, []);
}

beforeAll(async () => {
  server = http.createServer(handle);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
  base = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port);
});

afterAll(() => {
  server.close();
});

// A MAC per test: the kept list and the session are per portal and MAC.
function nextMac(): string {
  macCounter++;
  return '00:1A:79:00:01:' + macCounter.toString(16).toUpperCase();
}

function run(input: StalkerRequestInput): Promise<StalkerResult> {
  return new Promise((resolve) => { stalkerRequest(input, resolve); });
}

function page(result: StalkerResult): Page {
  expect(result.returnValue).toBe(true);
  return result as unknown as Page;
}

function failureCode(result: StalkerResult): string {
  expect(result.returnValue).toBe(false);
  return (result as LunaFailure).errorCode;
}

function catalog(mac: string, offset?: number): Promise<StalkerResult> {
  return run({ portalUrl: base + '/c/', mac: mac, op: 'catalog', ...(offset === undefined ? {} : { offset: offset }) });
}

describe('catalog pages', () => {
  it('answers a long list in pages and serves the later ones without asking the portal again', async () => {
    channelCount = CATALOG_PAGE_SIZE * 2 + 500;
    listRequests = 0;
    const mac = nextMac();
    const first = page(await catalog(mac));
    expect(first.channels).toHaveLength(CATALOG_PAGE_SIZE);
    expect(first.channels[0].id).toBe('1');
    expect(first.total).toBe(channelCount);
    expect(first.nextOffset).toBe(CATALOG_PAGE_SIZE);
    expect(first.genres).toHaveLength(1);

    const second = page(await catalog(mac, CATALOG_PAGE_SIZE));
    expect(second.channels).toHaveLength(CATALOG_PAGE_SIZE);
    expect(second.channels[0].id).toBe(String(CATALOG_PAGE_SIZE + 1));
    expect(second.genres).toEqual([]);
    expect(second.nextOffset).toBe(CATALOG_PAGE_SIZE * 2);

    const third = page(await catalog(mac, CATALOG_PAGE_SIZE * 2));
    expect(third.channels).toHaveLength(500);
    expect(third.nextOffset).toBeNull();
    expect(listRequests).toBe(1);

    // The list is dropped once its last page is read.
    expect(failureCode(await catalog(mac, CATALOG_PAGE_SIZE * 2))).toBe('stale');
  });

  it('answers a short list in one page and keeps nothing', async () => {
    channelCount = 10;
    const mac = nextMac();
    const only = page(await catalog(mac));
    expect(only.channels).toHaveLength(10);
    expect(only.nextOffset).toBeNull();
    expect(failureCode(await catalog(mac, 5))).toBe('stale');
  });

  it('asks for a fresh start when a later page has no list kept', async () => {
    expect(failureCode(await catalog(nextMac(), 100))).toBe('stale');
  });

  it('replaces the kept list when the app starts again', async () => {
    channelCount = CATALOG_PAGE_SIZE * 2 + 1;
    listRequests = 0;
    const mac = nextMac();
    await catalog(mac);
    await catalog(mac);
    expect(listRequests).toBe(2);
    const later = page(await catalog(mac, CATALOG_PAGE_SIZE));
    expect(later.channels[0].id).toBe(String(CATALOG_PAGE_SIZE + 1));
  });

  it('refuses an offset past the end of the kept list', async () => {
    channelCount = CATALOG_PAGE_SIZE + 5;
    const mac = nextMac();
    await catalog(mac);
    expect(failureCode(await catalog(mac, CATALOG_PAGE_SIZE + 5))).toBe('stale');
  });
});
