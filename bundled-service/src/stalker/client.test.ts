import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as nodeUrl from 'url';
import { stalkerRequest, type StalkerRequestInput, type StalkerResult } from './client';
import { registerStalkerService, type StalkerLunaMsg } from './service';
import type { LunaFailure } from '../luna-reply';

// A direct stream URL must not point at localhost: the protocol treats that
// as a placeholder that needs create_link.
const DIRECT = 'http://stream.example/live/11.ts';
const LINKED = 'http://cdn.example/play/xyz.ts?t=1';

interface Seen {
  path: string;
  action: string;
  query: nodeUrl.UrlWithParsedQuery['query'];
  headers: http.IncomingHttpHeaders;
}

interface PortalState {
  // Tokens the portal currently accepts.
  valid: string[];
  issued: number;
  // false: handshake mints tokens that are never accepted.
  accept: boolean;
  // How a refused token is answered: a plain-text 200, or HTTP 401.
  reject: 'text' | '401';
  // What create_link answers in `cmd`.
  linkCmd: string;
  seen: Seen[];
}

let server: http.Server;
let base = '';
let state: PortalState;
let macCounter = 0;

function freshState(): PortalState {
  return { valid: [], issued: 0, accept: true, reject: 'text', linkCmd: 'ffmpeg ' + LINKED, seen: [] };
}

function json(res: http.ServerResponse, js: unknown): void {
  res.end(JSON.stringify({ js: js }));
}

function handle(req: http.IncomingMessage, res: http.ServerResponse): void {
  const parsed = nodeUrl.parse(req.url || '', true);
  const action = String(parsed.query.action || '');
  state.seen.push({ path: parsed.pathname || '', action: action, query: parsed.query, headers: req.headers });
  if (parsed.pathname !== '/server/load.php') {
    res.statusCode = 404;
    res.end('not found');
    return;
  }
  if (action === 'handshake') {
    const token = 'tok' + String(++state.issued);
    if (state.accept) state.valid.push(token);
    json(res, { token: token });
    return;
  }
  const auth = String(req.headers.authorization || '');
  const token = auth.indexOf('Bearer ') === 0 ? auth.slice(7) : '';
  if (state.valid.indexOf(token) < 0) {
    if (state.reject === '401') {
      res.statusCode = 401;
      res.end('unauthorized');
    } else {
      res.end('Authorization failed.');
    }
    return;
  }
  if (action === 'get_profile') json(res, { id: 1 });
  else if (action === 'get_genres') json(res, [{ id: '*', title: 'All' }, { id: '1', title: 'News' }]);
  else if (action === 'get_all_channels') {
    json(res, {
      data: [
        { id: '10', name: 'One', number: '1', cmd: 'ffmpeg http://localhost/ch/10', tv_genre_id: '1' },
        { id: '11', name: 'Two', number: '2', cmd: 'ffmpeg ' + DIRECT, tv_genre_id: '1' },
      ],
    });
  } else if (action === 'create_link') json(res, { cmd: state.linkCmd });
  else if (action === 'get_short_epg') json(res, [{ name: 'News', descr: 'd', start_timestamp: 100, stop_timestamp: 200 }]);
  else json(res, []);
}

beforeAll(async () => {
  server = http.createServer(handle);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
  base = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port);
});

afterAll(() => {
  server.close();
});

beforeEach(() => {
  state = freshState();
});

// A MAC per test: sessions are cached per portal and MAC.
function nextMac(): string {
  macCounter++;
  const hex = ('0' + macCounter.toString(16)).slice(-2).toUpperCase();
  return '00:1A:79:00:00:' + hex;
}

function run(input: StalkerRequestInput): Promise<StalkerResult> {
  return new Promise((resolve) => { stalkerRequest(input, resolve); });
}

function success(result: StalkerResult): Record<string, unknown> {
  expect(result.returnValue).toBe(true);
  return result as Record<string, unknown>;
}

function failureCode(result: StalkerResult): string {
  expect(result.returnValue).toBe(false);
  return (result as LunaFailure).errorCode;
}

function count(action: string): number {
  return state.seen.filter(s => s.action === action).length;
}

describe('stalkerRequest catalog', () => {
  it('shakes hands, then lists genres and channels with the MAC cookie and token', async () => {
    const mac = nextMac();
    const result = success(await run({ portalUrl: base + '/c/', mac: mac, op: 'catalog' }));
    expect((result.genres as unknown[]).length).toBe(1);
    expect((result.channels as Array<{ id: string }>).map(c => c.id)).toEqual(['10', '11']);
    const handshake = state.seen[0];
    expect(handshake.action).toBe('handshake');
    expect(String(handshake.headers.cookie)).toContain('mac=' + mac);
    expect(String(handshake.headers['user-agent'])).toContain('MAG250');
    const channels = state.seen.filter(s => s.action === 'get_all_channels')[0];
    expect(channels.headers.authorization).toBe('Bearer tok1');
    expect(state.seen.map(s => s.action)).toEqual(['handshake', 'get_profile', 'get_genres', 'get_all_channels']);
  });

  it('reuses the session for the next request', async () => {
    const mac = nextMac();
    await run({ portalUrl: base + '/c/', mac: mac, op: 'catalog' });
    success(await run({ portalUrl: base + '/c/', mac: mac, op: 'epg', channelId: '10' }));
    expect(count('handshake')).toBe(1);
  });

  it('renews a refused token once and succeeds', async () => {
    const mac = nextMac();
    await run({ portalUrl: base + '/c/', mac: mac, op: 'catalog' });
    state.valid = [];
    success(await run({ portalUrl: base + '/c/', mac: mac, op: 'catalog' }));
    expect(count('handshake')).toBe(2);
  });

  it('gives up after one renewal when a plain-text refusal repeats', async () => {
    state.accept = false;
    const result = await run({ portalUrl: base + '/c/', mac: nextMac(), op: 'catalog' });
    expect(failureCode(result)).toBe('bad_response');
    expect(count('handshake')).toBe(2);
  });

  it('answers auth when the portal keeps refusing with HTTP 401', async () => {
    state.accept = false;
    state.reject = '401';
    const result = await run({ portalUrl: base + '/c/', mac: nextMac(), op: 'catalog' });
    expect(failureCode(result)).toBe('auth');
    expect(count('handshake')).toBe(2);
  });

  it('tries the next endpoint when one is missing', async () => {
    success(await run({ portalUrl: base, mac: nextMac(), op: 'catalog' }));
    const attempts = state.seen.filter(s => s.action === 'handshake').map(s => s.path);
    expect(attempts).toEqual(['/stalker_portal/server/load.php', '/portal.php', '/server/load.php']);
  });

  it('shares one handshake between concurrent requests', async () => {
    const mac = nextMac();
    const results = await Promise.all([
      run({ portalUrl: base + '/c/', mac: mac, op: 'catalog' }),
      run({ portalUrl: base + '/c/', mac: mac, op: 'epg', channelId: '10' }),
    ]);
    results.forEach(success);
    expect(count('handshake')).toBe(1);
  });
});

describe('stalkerRequest link and epg', () => {
  it('turns a placeholder cmd into the portal link', async () => {
    const result = success(await run({
      portalUrl: base + '/c/', mac: nextMac(), op: 'link', cmd: 'ffmpeg http://localhost/ch/10',
    }));
    expect(result.url).toBe(LINKED);
    const call = state.seen.filter(s => s.action === 'create_link')[0];
    expect(call.query.cmd).toBe('ffmpeg http://localhost/ch/10');
  });

  it('falls back to a direct cmd when create_link gives nothing', async () => {
    state.linkCmd = '';
    const result = success(await run({
      portalUrl: base + '/c/', mac: nextMac(), op: 'link', cmd: 'ffmpeg ' + DIRECT,
    }));
    expect(result.url).toBe(DIRECT);
  });

  it('answers no_link for a placeholder cmd when create_link gives nothing', async () => {
    state.linkCmd = '';
    const result = await run({
      portalUrl: base + '/c/', mac: nextMac(), op: 'link', cmd: 'ffmpeg http://localhost/ch/10',
    });
    expect(failureCode(result)).toBe('no_link');
  });

  it('lists the short epg and bounds its size', async () => {
    const result = success(await run({
      portalUrl: base + '/c/', mac: nextMac(), op: 'epg', channelId: '10', size: 99,
    }));
    expect(result.programs).toEqual([{ title: 'News', description: 'd', start: 100, stop: 200 }]);
    const call = state.seen.filter(s => s.action === 'get_short_epg')[0];
    expect(call.query.size).toBe('20');
    expect(call.query.ch_id).toBe('10');
  });
});

describe('stalkerRequest validation', () => {
  const mac = '00:1A:79:00:00:AA';

  it('rejects a bad MAC, portal, scheme, and operation without a request', async () => {
    expect(failureCode(await run({ portalUrl: base, mac: 'nope', op: 'catalog' }))).toBe('bad_mac');
    expect(failureCode(await run({ portalUrl: '', mac: mac, op: 'catalog' }))).toBe('bad_portal');
    expect(failureCode(await run({ portalUrl: 'https://portal.example/c/', mac: mac, op: 'catalog' })))
      .toBe('https_unsupported');
    expect(failureCode(await run({ portalUrl: base, mac: mac, op: 'nope' }))).toBe('bad_request');
    expect(failureCode(await run({ portalUrl: base, mac: mac, op: 'link' }))).toBe('bad_request');
    expect(failureCode(await run({ portalUrl: base, mac: mac, op: 'epg' }))).toBe('bad_request');
    expect(state.seen.length).toBe(0);
  });
});

describe('registerStalkerService', () => {
  function register(): (msg: StalkerLunaMsg) => void {
    let handler: ((msg: StalkerLunaMsg) => void) | null = null;
    registerStalkerService({ register: (_method, h) => { handler = h; } }, 'com.example.app');
    return handler as unknown as (msg: StalkerLunaMsg) => void;
  }

  it('denies a caller that is not the app', () => {
    const respond = vi.fn();
    register()({ respond: respond, payload: {}, ls2Message: { applicationID: () => 'com.other.app' } });
    expect(respond).toHaveBeenCalledTimes(1);
    expect((respond.mock.calls[0][0] as LunaFailure).errorCode).toBe('denied');
  });

  it('answers the app, with a failure for a bad payload', async () => {
    const reply = await new Promise<LunaFailure>((resolve) => {
      register()({
        respond: (r: unknown) => resolve(r as LunaFailure),
        payload: { op: 'catalog' },
        ls2Message: { applicationID: () => 'com.example.app' },
      });
    });
    expect(reply.returnValue).toBe(false);
    expect(reply.errorCode).toBe('bad_mac');
  });
});
