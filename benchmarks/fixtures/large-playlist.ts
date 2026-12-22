import { resolveLocalAddress, formatUrlHost, writeBenchmarkResponse } from '../shared/helpers.ts';
import { Socket } from 'node:net';
import { createServer, ServerResponse } from 'node:http';
import { once } from 'node:events';


export interface LargePlaylistCategoryFilter {
  mode: 'include' | 'exclude';
  ids: string[];
}

export interface LargePlaylistBenchmarkOptions {
  totalEntries: number;
  liveEntries: number;
  playlistBytes: number;
  sampleIntervalMs: number;
  chunkBytes: number;
  chunkDelayMs: number;
  accountId: string;
  expectedChannels?: number;
  liveCategories?: LargePlaylistCategoryFilter;
  timeoutMs: number;
  deviceIp?: string;
  advertisedHost?: string;
  port?: number;
}

// Streams a synthetic Xtream playlist of up to hundreds of thousands of
// entries and samples renderer RSS and page heap while the app loads it.

export const LARGE_PLAYLIST_CATEGORIES = 605;
const LARGE_PLAYLIST_KEPT_CATEGORIES = 30;

// Keeps about 5% of the large playlist's Live categories, as a user trimming
// a provider catalog down to a few countries would.
export function largePlaylistCategoryFilter(): LargePlaylistCategoryFilter {
  return {
    mode: 'include',
    ids: Array.from({ length: LARGE_PLAYLIST_KEPT_CATEGORIES }, (_, index) => String(index)),
  };
}

export function largePlaylistFilteredChannels(
  liveEntries: number,
  filter: LargePlaylistCategoryFilter,
): number {
  const kept = new Set(filter.ids.map(Number));
  let channels = 0;
  for (let index = 0; index < liveEntries; index++) {
    if (kept.has(index % LARGE_PLAYLIST_CATEGORIES)) channels++;
  }
  return channels;
}

type ServerOptions = Pick<LargePlaylistBenchmarkOptions,
  'advertisedHost' | 'deviceIp' | 'port' | 'playlistBytes' | 'totalEntries' | 'liveEntries' | 'chunkBytes' | 'chunkDelayMs'>;
type ServerStats = { catalogBytes: number; playlistDurationMs: number };
type StreamControl = { closed(): boolean; pause(milliseconds: number): Promise<void> };

export async function startLargePlaylistBenchmarkServer(options: ServerOptions) {
  const publicHost = options.advertisedHost ?? (
    options.deviceIp ? await resolveLocalAddress(options.deviceIp) : '127.0.0.1'
  );
  const bindHost = options.deviceIp ? '0.0.0.0' : '127.0.0.1';
  const stats = {
    catalogBytes: 0,
    playlistDurationMs: 0,
  };
  let origin = '';
  // Closing ends the responses still streaming and their paced chunk
  // delays, so a failed phase does not wait out a whole playlist.
  let closed = false;
  const sockets = new Set<Socket>();
  const pauses = new Set<{ timer: NodeJS.Timeout; resolve(): void }>();
  const control: StreamControl = {
    closed: () => closed,
    pause: milliseconds => new Promise<void>((resolve) => {
      if (closed) {
        resolve();
        return;
      }
      const pause = {
        resolve,
        timer: setTimeout(() => {
          pauses.delete(pause);
          resolve();
        }, milliseconds),
      };
      pauses.add(pause);
    }),
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url || '/', 'http://host');
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Cache-Control', 'no-store');
    if (url.pathname === '/tiny.m3u') {
      response.writeHead(200, { 'Content-Type': 'application/x-mpegURL' });
      response.end('#EXTM3U\n#EXTINF:-1,Control\nhttp://host/control\n');
      return;
    }
    if (url.pathname === '/xmltv.php') {
      response.writeHead(200, { 'Content-Type': 'application/xml' });
      response.end('<?xml version="1.0"?><tv></tv>');
      return;
    }
    if (url.pathname === '/player_api.php') {
      const action = url.searchParams.get('action');
      if (action === 'get_live_streams') {
        void streamLargeLiveCatalog(response, options, stats, control);
        return;
      }
      if (action === 'get_live_categories') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(Array.from({ length: LARGE_PLAYLIST_CATEGORIES }, (_, index) => ({
          category_id: String(index),
          category_name: `Group ${String(index).padStart(3, '0')}`,
        }))));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        user_info: {
          auth: 1,
          status: 'Active',
          max_connections: 1,
          allowed_output_formats: ['m3u8', 'ts'],
        },
        server_info: { timezone: 'UTC' },
      }));
      return;
    }
    if (url.pathname === '/get.php') {
      void streamLargePlaylist(response, origin, options, stats, control);
      return;
    }
    response.writeHead(404).end('Not found');
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(options.port ?? 0, bindHost);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Large playlist server did not bind to a TCP port');
  }
  origin = `http://${formatUrlHost(publicHost)}:${String(address.port)}`;
  return {
    origin,
    stats,
    close: async () => {
      closed = true;
      for (const pause of pauses) {
        clearTimeout(pause.timer);
        pause.resolve();
      }
      pauses.clear();
      const done = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await done;
    },
  };
}

async function streamLargeLiveCatalog(
  response: ServerResponse, options: ServerOptions, stats: ServerStats, control: StreamControl,
) {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  let batch = '[';
  let total = 0;
  for (let index = 0; index < options.liveEntries; index++) {
    batch += `${index ? ',' : ''}{"stream_id":"${largePlaylistEntryId(index)}",`
      + `"category_id":"${String(index % LARGE_PLAYLIST_CATEGORIES)}"}`;
    if (batch.length >= options.chunkBytes) {
      total += Buffer.byteLength(batch);
      if (control.closed() || !await writeBenchmarkResponse(response, batch)) return;
      batch = '';
    }
  }
  batch += ']';
  total += Buffer.byteLength(batch);
  if (!await writeBenchmarkResponse(response, batch)) return;
  stats.catalogBytes = total;
  response.end();
}

async function streamLargePlaylist(
  response: ServerResponse, origin: string, options: ServerOptions, stats: ServerStats, control: StreamControl,
) {
  const started = performance.now();
  const header = '#EXTM3U\n';
  const payloadBytes = options.playlistBytes - Buffer.byteLength(header);
  const recordBytes = Math.floor(payloadBytes / options.totalEntries);
  const largerRecords = payloadBytes % options.totalEntries;
  response.writeHead(200, {
    'Content-Length': String(options.playlistBytes),
    'Content-Type': 'application/octet-stream',
  });
  if (!await writeBenchmarkResponse(response, header)) return;
  let batch = '';
  for (let index = 0; index < options.totalEntries; index++) {
    const targetBytes = recordBytes + (index < largerRecords ? 1 : 0);
    batch += buildLargePlaylistRecord(index, targetBytes, origin, options.liveEntries);
    if (batch.length >= options.chunkBytes) {
      if (control.closed() || !await writeBenchmarkResponse(response, batch)) return;
      batch = '';
      if (options.chunkDelayMs > 0) await control.pause(options.chunkDelayMs);
    }
  }
  if (batch && !await writeBenchmarkResponse(response, batch)) return;
  stats.playlistDurationMs = performance.now() - started;
  response.end();
}

function buildLargePlaylistRecord(index: number, targetBytes: number, origin: string, liveEntries: number) {
  const id = largePlaylistEntryId(index < liveEntries
    ? index
    : (index - liveEntries) % liveEntries);
  const group = String(index % LARGE_PLAYLIST_CATEGORIES).padStart(3, '0');
  const kind = index < liveEntries
    ? 'live'
    : ['movie', 'series', 'vod'][index % 3];
  const extension = kind === 'live' ? 'ts' : kind === 'series' ? 'mkv' : 'mp4';
  const base = [
    `#EXTINF:-1 tvg-id="ch${id}" tvg-name="Channel ${id}" `
      + `group-title="Group ${group}" catchup="xc" catchup-days="7" `
      + `custom="v${id}",Channel ${id}\n`,
    '#EXTVLCOPT:http-user-agent=BenchmarkAgent\n',
    `${origin}/${kind}/u/p/${id}.${extension}\n`,
  ].join('');
  const paddingBytes = targetBytes - Buffer.byteLength(base);
  if (paddingBytes < 2) {
    throw new Error(
      `Large playlist record ${String(index)} needs ${String(Buffer.byteLength(base))} bytes, `
      + `but its target is ${String(targetBytes)}`,
    );
  }
  return `${base}#${'x'.repeat(paddingBytes - 2)}\n`;
}

function largePlaylistEntryId(index: number) {
  return String(index + 1).padStart(6, '0');
}
