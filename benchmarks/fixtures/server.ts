import { type InteractiveFixtureOptions, type InteractiveServer, generateInteractiveFixture, type InteractiveNetwork } from './interactive.ts';
import { resolveLocalAddress, formatUrlHost, writeBenchmarkResponse } from '../shared/helpers.ts';
import { createServer, ServerResponse } from 'node:http';
import { once } from 'node:events';
import { Socket } from 'node:net';


const CHUNK_BYTES = 64 * 1024;

export async function withFixtureServer<T>(
  options: Parameters<typeof startInteractiveBenchmarkServer>[0],
  run: (server: InteractiveServer) => Promise<T>,
) {
  const server = await startInteractiveBenchmarkServer(options);
  try {
    return await run(server);
  } finally {
    await server.close();
  }
}

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=',
  'base64',
);

export async function startInteractiveBenchmarkServer(
  options: InteractiveFixtureOptions & {
    deviceIp?: string;
    advertisedHost?: string;
    port?: number;
  },
): Promise<InteractiveServer> {
  const publicHost = options.advertisedHost ?? (
    options.deviceIp ? await resolveLocalAddress(options.deviceIp) : '127.0.0.1'
  );
  const bindHost = options.deviceIp ? '0.0.0.0' : '127.0.0.1';
  const server = createServer();
  server.listen(options.port ?? 0, bindHost);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Interactive benchmark server did not bind to a TCP port');
  }
  const origin = `http://${formatUrlHost(publicHost)}:${String(address.port)}`;
  const generated = generateInteractiveFixture(origin, options);
  const link = { bytesPerSecond: 0, rttMs: 0, nextFree: 0 };
  const stats: InteractiveServer['stats'] = { requests: 0, bytes: 0, byRoute: {}, timeline: {} };
  let since = performance.now();
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('request', (request, response) => {
    const url = new URL(request.url || '/', 'http://host');
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Cache-Control', 'no-store');
    stats.requests++;
    const route = requestRoute(url);
    stats.byRoute[route] = (stats.byRoute[route] ?? 0) + 1;
    // Per-10s request counts show whether a catalog load slows as it grows.
    const bucket = String(Math.floor((performance.now() - since) / 10_000) * 10);
    const counts = stats.timeline[route] ??= {};
    counts[bucket] = (counts[bucket] ?? 0) + 1;
    const body = routeInteractiveRequest(url, generated);
    const respond = () => {
      if (response.destroyed) return;
      if (!body) {
        response.writeHead(404).end('Not found');
        return;
      }
      response.writeHead(200, {
        'Content-Type': body.type,
        'Content-Length': String(body.data.byteLength),
      });
      stats.bytes += body.data.byteLength;
      void sendThrottled(response, body.data, link);
    };
    if (link.rttMs) setTimeout(respond, link.rttMs);
    else respond();
  });
  return {
    origin,
    stats,
    fixture: generated.summary,
    changeGuideTitle() {
      // Change one title in place without regenerating time-dependent slots.
      const offset = generated.epg.indexOf('<title>Program 0-0</title>');
      if (offset < 0) throw new Error('Missing benchmark guide title');
      generated.epg.write('<title>Updated 0-0</title>', offset);
    },
    // Every response shares one link, as a household connection would.
    setNetwork(network) {
      link.bytesPerSecond = network.bytesPerSecond;
      link.rttMs = network.rttMs;
      link.nextFree = 0;
      stats.requests = 0;
      stats.bytes = 0;
      stats.byRoute = {};
      stats.timeline = {};
      since = performance.now();
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, 'close');
    },
  };
}

function requestRoute(url: URL) {
  if (url.pathname !== '/player_api.php') {
    return url.pathname.startsWith('/img/') ? '/img' : url.pathname;
  }
  const action = url.searchParams.get('action') ?? 'account';
  return url.searchParams.has('category_id') ? `${action}&category_id` : action;
}

function routeInteractiveRequest(url: URL, generated: ReturnType<typeof generateInteractiveFixture>) {
  const json = (data: Buffer) => ({ type: 'application/json', data });
  if (url.pathname.startsWith('/img/')) return { type: 'image/png', data: PNG_1X1 };
  if (url.pathname === '/list.m3u') {
    return { type: 'application/x-mpegURL', data: generated.m3u };
  }
  if (url.pathname === '/get.php') {
    return { type: 'application/octet-stream', data: generated.xtreamPlaylist };
  }
  if (url.pathname === '/xmltv.php' || url.pathname === '/epg.xml') {
    return { type: 'application/xml', data: generated.epg };
  }
  if (url.pathname !== '/player_api.php') return null;
  const category = url.searchParams.get('category_id');
  switch (url.searchParams.get('action')) {
    case null:
      return json(generated.account);
    case 'get_live_streams':
      return json(generated.liveStreams);
    case 'get_live_categories':
      return json(generated.liveCategories);
    case 'get_vod_categories':
      return json(generated.vodCategories);
    case 'get_series_categories':
      return json(generated.seriesCategories);
    case 'get_vod_streams':
      return json(category === null
        ? Buffer.concat(['[', ...joinJsonParts(generated.vodByCategory), ']'].map(toBuffer))
        : generated.vodByCategory[Number(category)] ?? Buffer.from('[]'));
    case 'get_series':
      return json(category === null
        ? Buffer.concat(['[', ...joinJsonParts(generated.seriesByCategory), ']'].map(toBuffer))
        : generated.seriesByCategory[Number(category)] ?? Buffer.from('[]'));
    case 'get_simple_data_table':
    case 'get_simple_date_table':
      return json(Buffer.from('{"epg_listings":[]}'));
    default:
      return json(Buffer.from('[]'));
  }
}

function toBuffer(value: string | Buffer) {
  return typeof value === 'string' ? Buffer.from(value) : value;
}

function joinJsonParts(arrays: Buffer[]) {
  const parts = [];
  for (const array of arrays) {
    const inner = array.subarray(1, array.byteLength - 1);
    if (!inner.byteLength) continue;
    if (parts.length) parts.push(',');
    parts.push(inner);
  }
  return parts;
}

async function sendThrottled(response: ServerResponse, data: Buffer, link: InteractiveNetwork & { nextFree: number }) {
  if (!link.bytesPerSecond) {
    response.end(data);
    return;
  }
  for (let offset = 0; offset < data.byteLength; offset += CHUNK_BYTES) {
    const chunk = data.subarray(offset, Math.min(data.byteLength, offset + CHUNK_BYTES));
    const now = performance.now();
    const start = Math.max(now, link.nextFree);
    link.nextFree = start + chunk.byteLength / link.bytesPerSecond * 1000;
    const wait = link.nextFree - now;
    if (wait >= 1) await new Promise(resolve => setTimeout(resolve, wait));
    if (response.destroyed) return;
    if (!await writeBenchmarkResponse(response, chunk)) return;
  }
  response.end();
}
