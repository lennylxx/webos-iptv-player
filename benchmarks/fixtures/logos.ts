import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { formatUrlHost, resolveLocalAddress } from '../shared/helpers.ts';

export const modes = ['none', 'png', 'broken'] as const;
export type LogoMode = typeof modes[number];
export const workload = { channels: 1000, keys: 48, delayMs: 40, rounds: 3 };

export interface LogoNetwork { deviceIp: string; advertisedHost?: string; port?: number }

export async function withLogoFixture<T>(mode: LogoMode, png: Buffer, run: (origin: string) => Promise<T>,
  network?: LogoNetwork) {
  const host = network ? network.advertisedHost ?? await resolveLocalAddress(network.deviceIp) : '127.0.0.1';
  const server = createServer();
  server.listen(network?.port ?? 0, network ? '0.0.0.0' : host);
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing logo fixture port');
    const origin = `http://${formatUrlHost(host)}:${address.port}`;
    // The TV shares a browser cache across launches, including fixed-port runs.
    const prefix = randomUUID();
    const ids = Array.from({ length: workload.channels }, (_, i) => i);
    const playlist = `#EXTM3U url-tvg="${origin}/guide.xml"\n` + ids.map(i => {
      const logo = mode === 'none' ? '' : ` tvg-logo="${origin}/${prefix}/${i}.png"`;
      return `#EXTINF:-1 tvg-id="ch${i}"${logo} group-title="Group",Channel ${i}\n${origin}/${i}.m3u8`;
    }).join('\n');
    const now = network ? Date.now() : Date.UTC(2024, 2, 9, 12, 10);
    const timestamp = (offset: number) => new Date(now + offset * 60000).toISOString().slice(0, 19).replace(/\D/g, '') + ' +0000';
    const times = `start="${timestamp(-10)}" stop="${timestamp(50)}"`;
    const guide = '<tv>' + ids.map(i => `<channel id="ch${i}"><display-name>Channel ${i}</display-name></channel>`).join('')
      + ids.map(i => `<programme channel="ch${i}" ${times}><title>Program ${i}</title></programme>`).join('')
      + '</tv>';
    const requests: string[] = [];
    server.on('request', (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      const path = req.url;
      if (path === '/start') {
        requests.length = 0;
        res.writeHead(204).end();
      } else if (path === '/list.m3u') res.writeHead(200, { 'Content-Type': 'application/x-mpegurl' }).end(playlist);
      else if (path === '/guide.xml') res.writeHead(200, { 'Content-Type': 'application/xml' }).end(guide);
      else if (path?.endsWith('.m3u8')) {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
          .end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n');
      } else if (path?.endsWith('.png')) {
        requests.push(path);
        setTimeout(() => {
          res.setHeader('Cache-Control', 'max-age=3600');
          if (mode === 'png') res.writeHead(200, { 'Content-Type': 'image/png' }).end(png);
          else res.writeHead(404).end();
        }, workload.delayMs);
      } else res.writeHead(404).end();
    });
    const result = await run(origin);
    if (mode !== 'none' && !requests.length) throw new Error(`No ${mode} requests while scrolling`);
    return { ...result, requests: requests.length, unique: new Set(requests).size };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
