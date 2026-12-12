import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as zlib from 'zlib';
import { fetchTextStream, type TextStreamResult } from './stream-fetch';

const TEXT = '{"js":{"data":[{"id":"1","name":"One"},{"id":"2","name":"Two"}]}}';
// Three bytes: E2 94 83.
const BAR = '\u2503';

let server: http.Server;
let base = '';

function sendInPieces(res: http.ServerResponse, pieces: Buffer[]): void {
  let at = 0;
  const next = (): void => {
    if (at >= pieces.length) {
      res.end();
      return;
    }
    res.write(pieces[at++]);
    setTimeout(next, 5);
  };
  next();
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = req.url || '';
    if (path === '/pieces') {
      sendInPieces(res, [Buffer.from(TEXT.slice(0, 10)), Buffer.from(TEXT.slice(10, 40)), Buffer.from(TEXT.slice(40))]);
    } else if (path === '/gzip') {
      res.setHeader('Content-Encoding', 'gzip');
      res.end(zlib.gzipSync(TEXT));
    } else if (path === '/split-character') {
      const bytes = Buffer.from('a' + BAR + 'b');
      // Cut inside the three-byte character.
      sendInPieces(res, [bytes.slice(0, 2), bytes.slice(2, 3), bytes.slice(3)]);
    } else if (path === '/bom') {
      res.end('\ufeff' + TEXT);
    } else if (path === '/big') {
      res.end(Buffer.alloc(100000, 0x61));
    } else if (path === '/redirect') {
      res.statusCode = 302;
      res.setHeader('Location', '/pieces');
      res.end();
    } else if (path === '/headers') {
      res.end(JSON.stringify({ cookie: req.headers.cookie || '', auth: req.headers.authorization || '' }));
    } else if (path === '/missing') {
      res.statusCode = 404;
      res.end('nope');
    } else if (path === '/slow') {
      res.write('start');
      // Never ends.
    } else {
      res.statusCode = 500;
      res.end();
    }
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
  base = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port);
});

afterAll(() => {
  server.close();
});

function read(
  path: string,
  options: { headers?: Record<string, string>; maxBytes?: number; timeoutMs?: number; onText?: (text: string) => void } = {},
): Promise<{ result: TextStreamResult; pieces: string[] }> {
  return new Promise((resolve) => {
    const pieces: string[] = [];
    fetchTextStream(
      { url: base + path, headers: options.headers || {}, timeoutMs: options.timeoutMs || 5000, maxBytes: options.maxBytes || 1000000 },
      (text) => {
        pieces.push(text);
        if (options.onText) options.onText(text);
      },
      (result) => resolve({ result: result, pieces: pieces }),
    );
  });
}

describe('fetchTextStream', () => {
  it('hands the answer over in pieces, in order, that join to the whole text', async () => {
    const { result, pieces } = await read('/pieces');
    expect(result).toEqual({ returnValue: true, status: 200 });
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.join('')).toBe(TEXT);
  });

  it('decodes a gzip answer', async () => {
    const { result, pieces } = await read('/gzip');
    expect(result.returnValue).toBe(true);
    expect(pieces.join('')).toBe(TEXT);
  });

  it('keeps a character that two pieces share', async () => {
    const { result, pieces } = await read('/split-character');
    expect(result.returnValue).toBe(true);
    expect(pieces.join('')).toBe('a' + BAR + 'b');
  });

  it('drops a byte order mark', async () => {
    const { pieces } = await read('/bom');
    expect(pieces.join('')).toBe(TEXT);
  });

  it('follows a redirect', async () => {
    const { result, pieces } = await read('/redirect');
    expect(result.returnValue).toBe(true);
    expect(pieces.join('')).toBe(TEXT);
  });

  it('sends the headers it is given', async () => {
    const { pieces } = await read('/headers', { headers: { cookie: 'mac=00:1A:79:00:00:01', authorization: 'Bearer t' } });
    expect(JSON.parse(pieces.join(''))).toEqual({ cookie: 'mac=00:1A:79:00:00:01', auth: 'Bearer t' });
  });

  it('fails with the status for an HTTP error', async () => {
    const { result } = await read('/missing');
    expect(result).toMatchObject({ returnValue: false, errorCode: 'http_404' });
  });

  it('stops with too_large past the cap', async () => {
    const { result } = await read('/big', { maxBytes: 1000 });
    expect(result).toMatchObject({ returnValue: false, errorCode: 'too_large' });
  });

  it('times out an answer that never ends', async () => {
    const { result, pieces } = await read('/slow', { timeoutMs: 100 });
    expect(result).toMatchObject({ returnValue: false, errorCode: 'timeout' });
    expect(pieces.join('')).toBe('start');
  });

  it('fails with decode when the piece handler throws, and reads no further', async () => {
    let calls = 0;
    const { result } = await read('/pieces', {
      onText: () => {
        calls++;
        throw new Error('unreadable');
      },
    });
    expect(result).toMatchObject({ returnValue: false, errorCode: 'decode' });
    expect(calls).toBe(1);
  });

  it('refuses a URL that is not http or https', async () => {
    const result = await new Promise<TextStreamResult>((resolve) => {
      fetchTextStream({ url: 'ftp://host/x', headers: {}, timeoutMs: 1000, maxBytes: 1000 }, () => undefined, resolve);
    });
    expect(result).toMatchObject({ returnValue: false, errorCode: 'bad_url' });
  });
});
