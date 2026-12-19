/**
 * One GET of an http(s) URL whose answer is handed over as decoded text, piece
 * by piece, as it arrives, instead of held whole: a portal's full channel list
 * runs to tens of MB, more than the TV's service can keep as one text.
 * Redirects, gzip, headers, and the timeout work as in manifest-fetch.ts.
 */

import * as http from 'http';
import * as nodeUrl from 'url';
import * as zlib from 'zlib';
import { StringDecoder } from 'string_decoder';
import { manifestFetchFailure, sanitizeHeaders, type ManifestFetchFailure } from '../fetch/manifest-fetch';
import { httpUrl, isRedirect, nextHop, requestHeaders, transport, upstreamOptions } from '../upstream';

export interface TextStreamRequest {
  url: string;
  headers: Record<string, string>;
  /** For the whole request, redirects and download included. */
  timeoutMs: number;
  /** A safety net on the decoded size, not a bound on memory: nothing is held. */
  maxBytes: number;
}

/** errorCode: bad_url, timeout, too_large, too_many_redirects, network, decode, or http_NNN. */
export type TextStreamResult = { returnValue: true; status: number } | ManifestFetchFailure;

/**
 * Calls `onText` with each piece of the answer in order; `done` runs exactly
 * once, after the last piece. A piece handler that throws ends the request
 * with a decode failure.
 */
export function fetchTextStream(
  input: TextStreamRequest,
  onText: (text: string) => void,
  done: (result: TextStreamResult) => void,
): void {
  const first = httpUrl(input.url);
  if (!first) {
    done(manifestFetchFailure('bad_url', 'Only http and https URLs are allowed'));
    return;
  }
  let finished = false;
  let active: http.ClientRequest | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const finish = (result: TextStreamResult): void => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    const req = active;
    active = null;
    if (req) req.abort();
    done(result);
  };
  timer = setTimeout(() => {
    finish(manifestFetchFailure('timeout', 'Request timed out'));
  }, input.timeoutMs);

  const hop = (url: nodeUrl.Url, redirects: number, carried: Record<string, string>, auth: string): void => {
    const options = upstreamOptions(url, 'GET', requestHeaders(url.protocol || '', carried), auth, false);
    let req: http.ClientRequest;
    try {
      req = transport(url).request(options);
    } catch (e) {
      finish(manifestFetchFailure('bad_url', e instanceof Error ? e.message : String(e)));
      return;
    }
    active = req;
    req.on('error', (e: Error) => {
      if (active === req) finish(manifestFetchFailure('network', e.message));
    });
    req.on('response', (res: http.IncomingMessage) => {
      if (finished || active !== req) {
        res.resume();
        return;
      }
      const status = res.statusCode || 0;
      const location = res.headers.location;
      if (isRedirect(status, location)) {
        res.resume();
        active = null;
        const next = nextHop(url, location, redirects, carried, auth);
        if (next === 'too_many_redirects') {
          finish(manifestFetchFailure('too_many_redirects', 'Too many redirects', status));
        } else if (next === 'bad_url') {
          finish(manifestFetchFailure('bad_url', 'Redirect left http and https', status));
        } else {
          hop(next.url, redirects + 1, next.carried, next.auth);
        }
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        finish(manifestFetchFailure('http_' + String(status), 'HTTP ' + String(status), status));
        return;
      }
      const encoding = String(res.headers['content-encoding'] || '').trim().toLowerCase();
      let body: NodeJS.ReadableStream = res;
      if (encoding === 'gzip' || encoding === 'x-gzip') body = res.pipe(zlib.createGunzip());
      else if (encoding === 'deflate') body = res.pipe(zlib.createInflate());
      else if (encoding && encoding !== 'identity') {
        finish(manifestFetchFailure('decode', 'Unsupported content encoding', status));
        return;
      }
      // Holds the bytes of a character a piece ends in the middle of.
      const decoder = new StringDecoder('utf8');
      let length = 0;
      let atStart = true;
      const emit = (text: string): void => {
        if (!text || finished) return;
        let piece = text;
        if (atStart) {
          atStart = false;
          // Dropped as the page's TextDecoder drops it.
          if (piece.charCodeAt(0) === 0xfeff) piece = piece.slice(1);
        }
        try {
          onText(piece);
        } catch {
          finish(manifestFetchFailure('decode', 'The answer could not be read', status));
        }
      };
      // Counts decoded bytes, so a compressed body cannot expand past the cap.
      body.on('data', (chunk: Buffer) => {
        if (finished) return;
        length += chunk.length;
        if (length > input.maxBytes) {
          finish(manifestFetchFailure('too_large', 'Response exceeds ' + String(input.maxBytes) + ' bytes', status));
          return;
        }
        emit(decoder.write(chunk));
      });
      if (body !== res) {
        body.on('error', (e: Error) => {
          finish(manifestFetchFailure('decode', e.message, status));
        });
      }
      res.on('aborted', () => {
        finish(manifestFetchFailure('network', 'Response aborted', status));
      });
      body.on('end', () => {
        if (finished) return;
        active = null;
        emit(decoder.end());
        finish({ returnValue: true, status: status });
      });
    });
    req.end();
  };

  hop(first, 0, sanitizeHeaders(input.headers), first.auth || '');
}
