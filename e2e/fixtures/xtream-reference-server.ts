import { readFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { XtreamReferenceProfile } from '../../src/test/xtream/live';
import { XtreamPanel, type FullPanelOptions } from '../../src/test/xtream/panel';

export type { XtreamReferenceProfile, FullPanelOptions };

export interface XtreamRecordedRequest {
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
}

interface RequestWaiter {
  predicate: (request: XtreamRecordedRequest) => boolean;
  resolve: (request: XtreamRecordedRequest) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const HLS = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n';

export class XtreamReferenceServer {
  origin = '';
  private server: Server | null = null;
  private readonly recorded: XtreamRecordedRequest[] = [];
  private readonly waiters: RequestWaiter[] = [];

  private panel!: XtreamPanel;
  private readonly overrides = new Map<string, { status: number; body: string }>();

  constructor(private readonly config: XtreamReferenceProfile | FullPanelOptions) {}

  respondOnce(action: string, status: number, body: string): void {
    this.overrides.set(action, { status, body });
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.server = createServer((request, response) => {
      const url = new URL(request.url || '/', this.origin || 'http://127.0.0.1');
      const recorded = {
        method: request.method || 'GET',
        pathname: url.pathname,
        searchParams: new URLSearchParams(url.searchParams),
      };
      this.recorded.push(recorded);
      this.resolveWaiters(recorded);

      response.setHeader('Access-Control-Allow-Origin', '*');
      response.setHeader('Cache-Control', 'no-store');
      if (request.method === 'OPTIONS') {
        response.setHeader('Access-Control-Allow-Headers', 'Range');
        response.writeHead(204);
        response.end();
        return;
      }
      this.respond(url, response, request.headers.range);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => {
        this.server!.off('error', reject);
        const address = this.server!.address() as AddressInfo;
        this.origin = `http://127.0.0.1:${address.port}`;
        this.panel = new XtreamPanel(this.origin, this.config);
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('Xtream reference server stopped'));
    }
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }

  actions(): string[] {
    return this.recorded
      .filter(request => request.pathname === '/player_api.php')
      .map(request => request.searchParams.get('action') || 'account_info');
  }

  timeshiftPaths(): string[] {
    const paths = this.recorded
      .map(request => request.pathname)
      .filter(path => path.indexOf('/timeshift/') === 0);
    return paths.filter((path, index) => paths.indexOf(path) === index);
  }

  waitForRequest(
    predicate: (request: XtreamRecordedRequest) => boolean,
    timeoutMs = 10000,
  ): Promise<XtreamRecordedRequest> {
    const existing = this.recorded.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter: RequestWaiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new Error('Timed out waiting for Xtream request'));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  private resolveWaiters(request: XtreamRecordedRequest): void {
    for (let index = this.waiters.length - 1; index >= 0; index--) {
      const waiter = this.waiters[index];
      if (!waiter.predicate(request)) continue;
      this.waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(request);
    }
  }

  private respond(url: URL, response: ServerResponse, range?: string): void {
    const result = this.panel.response(url, this.overrides);
    if (result) {
      this.text(response, result.status, result.contentType, result.body);
      return;
    }
    if (this.panel.catalog) {
      if (url.pathname === '/art/poster.svg' || url.pathname === '/art/backdrop.svg') {
        this.text(response, 200, 'image/svg+xml',
          '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="90"><rect width="60" height="90" fill="#345"/></svg>');
        return;
      }
      if (url.pathname === '/sub1.srt') {
        this.text(response, 200, 'application/x-subrip', '1\n00:00:00,000 --> 00:00:01,000\nA line.\n');
        return;
      }
      const redirected = url.pathname.startsWith('/media/');
      const path = redirected ? url.pathname.slice('/media'.length) : url.pathname;
      const vod = this.panel.catalog.media.has(path);
      if (vod || /^\/live\/u1\/p1\/10[12]\.(ts|m3u8)$/.test(path)) {
        if (!redirected && this.panel.options?.playback?.redirect) {
          response.writeHead(302, { Location: '/media' + path });
          response.end();
        } else if (vod) {
          this.movie(response, range);
        } else {
          this.stream(response, path.endsWith('.m3u8'));
        }
        return;
      }
      if (url.pathname.startsWith('/live/')) {
        this.text(response, 404, 'text/plain', 'Not found');
        return;
      }
    }

    if (url.pathname.indexOf('/timeshift/') === 0) {
      if (this.panel.profile === 'catchup-variants' && !url.pathname.endsWith('.m3u8')) {
        this.text(response, 404, 'text/plain', 'Not found');
        return;
      }
      this.stream(response, url.pathname.endsWith('.m3u8'));
      return;
    }

    if (url.pathname === '/streaming/timeshift.php' ||
        url.pathname.indexOf('/live/') === 0 ||
        url.pathname.indexOf('/direct/') === 0) {
      this.stream(response, url.pathname.endsWith('.m3u8'));
      return;
    }

    this.text(response, 404, 'text/plain', 'Not found');
  }

  private movie(response: ServerResponse, range?: string): void {
    const bytes = readFileSync('resources/black.mp4');
    response.setHeader('Content-Type', 'video/mp4');
    response.setHeader('Accept-Ranges', 'bytes');
    const match = range?.match(/^bytes=(\d+)-(\d*)$/);
    if (!match) {
      response.end(bytes);
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(match[2] ? Number(match[2]) : bytes.length - 1, bytes.length - 1);
    if (start > end) {
      response.writeHead(416, { 'Content-Range': 'bytes */' + bytes.length });
      response.end();
      return;
    }
    response.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
      'Content-Length': end - start + 1,
    });
    response.end(bytes.subarray(start, end + 1));
  }

  private stream(response: ServerResponse, hls: boolean): void {
    if (hls) {
      this.text(response, 200, 'application/vnd.apple.mpegurl', HLS);
    } else {
      this.text(response, 200, 'video/mp2t', '');
    }
  }

  private text(
    response: ServerResponse,
    status: number,
    contentType: string,
    body: string,
  ): void {
    response.writeHead(status, { 'Content-Type': contentType });
    response.end(body);
  }
}
