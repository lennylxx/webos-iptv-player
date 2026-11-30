import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchClearKeys } from './clearkey-license';

const KID = '00112233445566778899aabbccddeeff';
const KID_B64 = 'ABEiM0RVZneImaq7zN3u_w';
const KEY_B64 = '_-7dzLuqmYh3ZlVEMyIRAA';
const KEY = 'ffeeddccbbaa99887766554433221100';

function answer(body: unknown, status = 200): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('fetchClearKeys', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('posts a W3C ClearKey request for the key IDs and returns the keys as hex', async () => {
    const fetchMock = answer({ keys: [{ kty: 'oct', kid: KID_B64, k: KEY_B64 }], type: 'temporary' });

    const result = await fetchClearKeys('http://host/license', [KID], { 'X-Some-Token': 'abc123' }, 1000);

    expect(result).toEqual({ ok: true, keys: { [KID]: KEY } });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://host/license');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json', 'X-Some-Token': 'abc123' });
    expect(JSON.parse(String(init.body))).toEqual({ kids: [KID_B64], type: 'temporary' });
  });

  it.each([
    ['a refused request', [{ error: 'denied' }, 403], 'http_403'],
    ['a body that is not JSON', ['<html>', 200], 'parse'],
    ['an invalid key', [{ keys: [{ kty: 'oct', kid: KID_B64, k: 'short' }] }, 200], 'parse'],
    ['keys for other IDs only', [{ keys: [{ kty: 'oct', kid: KEY_B64, k: KEY_B64 }] }, 200], 'no_key'],
  ] as const)('fails on %s', async (_label, [body, status], reason) => {
    answer(body, status);
    expect(await fetchClearKeys('http://host/license', [KID], {}, 1000)).toEqual({ ok: false, reason });
  });

  it('keeps a Content-Type the license headers set, in any case', async () => {
    const fetchMock = answer({ keys: [{ kty: 'oct', kid: KID_B64, k: KEY_B64 }] });

    await fetchClearKeys('http://host/license', [KID], { 'content-type': 'text/plain' }, 1000);

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.headers).toEqual({ 'content-type': 'text/plain' });
  });

  it.each([
    ['a JWK set with hex IDs and keys', { keys: [{ kty: 'oct', kid: KID, k: KEY }] }],
    ['a JWK set without kty', { keys: [{ kid: KID_B64, k: KEY_B64 }] }],
    ['a plain hex map', { [KID]: KEY }],
    ['a plain base64url map', { [KID_B64]: KEY_B64 }],
  ] as const)('accepts %s', async (_label, body) => {
    answer(body);
    expect(await fetchClearKeys('http://host/license', [KID], {}, 1000)).toEqual({ ok: true, keys: { [KID]: KEY } });
  });

  it('requires a key for every key ID', async () => {
    const other = 'aabbccddeeff00112233445566778899';
    answer({ keys: [{ kty: 'oct', kid: KID_B64, k: KEY_B64 }] });
    expect(await fetchClearKeys('http://host/license', [KID, other], {}, 1000))
      .toEqual({ ok: false, reason: 'partial' });
  });

  it('returns every key for several key IDs', async () => {
    const other = 'aabbccddeeff00112233445566778899';
    answer({ [KID]: KEY, [other]: KID });
    expect(await fetchClearKeys('http://host/license', [KID, other], {}, 1000))
      .toEqual({ ok: true, keys: { [KID]: KEY, [other]: KID } });
  });

  it('fails as cancelled when its signal aborts', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })));
    const controller = new AbortController();
    const pending = fetchClearKeys('http://host/license', [KID], {}, 1000, controller.signal);
    controller.abort();
    expect(await pending).toEqual({ ok: false, reason: 'cancelled' });
  });

  it('fails on a timeout', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })));
      const pending = fetchClearKeys('http://host/license', [KID], {}, 1000);
      await vi.advanceTimersByTimeAsync(1001);
      expect(await pending).toEqual({ ok: false, reason: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails on a network error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expect(await fetchClearKeys('http://host/license', [KID], {}, 1000)).toEqual({ ok: false, reason: 'network' });
  });
});
