import { once } from 'node:events';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { formatUrlHost, resolveLocalAddress } from '../shared/helpers.ts';

export function xmltvSource(scale: number) {
  const { text, channelIds, channelNames } = buildXMLTVPipelineFixture(scale);
  const body = gzipSync(Buffer.from(text));
  const sizes = { compressedBytes: body.byteLength, uncompressedBytes: Buffer.byteLength(text) };
  return { body, options: (url: string) => ({ url, ...sizes, channelIds, channelNames }) };
}

function buildXMLTVPipelineFixture(scale: number) {
  const sourceChannels = Math.max(2, Math.round(scale / 25));
  const slots = Math.max(1, Math.round(scale / sourceChannels));
  const keptChannels = Math.max(1, Math.round(sourceChannels * 0.15));
  const base = Date.now() - 6 * 24 * 60 * 60 * 1000;
  const two = (value: number) => `0${String(value)}`.slice(-2);
  const xmltvTime = (value: number) => {
    const date = new Date(value);
    return `${String(date.getUTCFullYear())}${two(date.getUTCMonth() + 1)}`
      + `${two(date.getUTCDate())}${two(date.getUTCHours())}`
      + `${two(date.getUTCMinutes())}${two(date.getUTCSeconds())} +0000`;
  };
  const parts = ['<tv>'];
  for (let index = 0; index < sourceChannels; index++) {
    parts.push(
      `<channel id="ch${String(index)}"><display-name>Channel ${String(index)}</display-name>`,
      `<icon src="http://host/logo/${String(index)}.png" /></channel>`,
    );
  }
  for (let index = 0; index < sourceChannels; index++) {
    for (let slot = 0; slot < slots; slot++) {
      const start = base + slot * 20_000;
      parts.push(
        `<programme start="${xmltvTime(start)}" stop="${xmltvTime(start + 20_000)}"`,
        ` channel="ch${String(index)}"><title>Program ${String(index)}-${String(slot)}</title>`,
        `<desc>Synthetic description for slot ${String(slot)} of channel ${String(index)}, `,
        'padded to the length a real guide carries so programme bodies cost ',
        'what they cost in production.</desc>',
        `<category>Category ${String(index % 12)}</category>`,
        `<icon src="http://host/img/${String(index)}-${String(slot)}.png" /></programme>`,
      );
    }
  }
  parts.push('</tv>');
  const channelIds = [];
  const channelNames = [];
  for (let index = 0; index < keptChannels; index++) {
    if (index % 2 === 0) channelIds.push(`ch${String(index)}`);
    channelNames.push(`channel ${String(index)}`);
  }
  return { text: parts.join(''), channelIds, channelNames };
}

export async function startXMLTVBenchmarkServer(deviceIp: string, body: Buffer, options: {
  chunkBytes?: number; chunkDelayMs?: number; advertisedHost?: string; port?: number;
}) {
  const chunkBytes = options.chunkBytes ?? 16 * 1024;
  const chunkDelayMs = options.chunkDelayMs ?? 1;
  const host = options.advertisedHost ?? await resolveLocalAddress(deviceIp);
  const server = createServer(async (request, response) => {
    if (request.url !== '/benchmark-guide.xml.gz') {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      'Access-Control-Allow-Origin': '*',
      'Content-Length': String(body.byteLength),
      'Content-Type': 'application/gzip',
    });
    for (let offset = 0; offset < body.byteLength; offset += chunkBytes) {
      if (response.destroyed) return;
      const end = Math.min(offset + chunkBytes, body.byteLength);
      if (!response.write(body.subarray(offset, end))) {
        await once(response, 'drain');
      }
      if (end < body.byteLength && chunkDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, chunkDelayMs));
      }
    }
    response.end();
  });
  server.listen(options.port ?? 0, '0.0.0.0');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('XMLTV benchmark server did not bind to a TCP port');
  }
  return {
    url: `http://${formatUrlHost(host)}:${String(address.port)}/benchmark-guide.xml.gz`,
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
}
