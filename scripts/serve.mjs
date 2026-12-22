import { createServer } from 'http';
import { readFile } from 'fs/promises';
import { join, extname } from 'path';
import { LEGACY_HEADER, readLegacyAsset } from './chromium-53-simulation.mjs';

const PORT = Number(process.env.PREVIEW_PORT) || 3000;
const DIR = 'dist';
const writeProbe = process.env.BENCHMARK_SUITE === 'cache-writes'
  ? `(${(await import('../benchmarks/probes/cache-writes.ts')).installWriteProbe.toString()})();\n` : '';

const MIME = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.m3u': 'application/x-mpegurl',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ts': 'video/mp2t',
  '.ttml': 'application/ttml+xml',
  '.vtt': 'text/vtt',
  '.xml': 'application/xml',
};

createServer(async (req, res) => {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  const file = join(DIR, pathname === '/' ? '/index.html' : pathname);
  try {
    const ext = extname(file);
    // The `chromium-53-simulation` Playwright project asks for the webOS 4
    // engine via this header; a plain preview never sends it.
    const legacy = req.headers[LEGACY_HEADER] === '1';
    const data = legacy ? await readLegacyAsset(file, pathname) : await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      Vary: LEGACY_HEADER,
    });
    if (writeProbe && pathname === '/js/app-worker.js') res.write(writeProbe);
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}).listen(PORT, () => {
  console.log(`Preview: http://localhost:${PORT}`);
});
