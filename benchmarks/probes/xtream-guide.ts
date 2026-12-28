// Bundle with esbuild for Node and run one profile per fresh process.
import { XmltvBlocks } from '../../src/parsers/xmltv-blocks';
import { packEpg, unpackEpgSliced } from '../../src/services/epg-cache-codec';
import { programmeRunsOf } from '../../src/services/epg-programme-store';
import { buildSourceIndex } from '../../src/workers/search-source-index';
import { expandText } from '../../src/utils/text-block';

const profiles: Record<string, [number, number, number]> = {
  dense: [1, 2352, 1], shared: [1000, 130000, 5], standard: [10000, 100000, 1],
  large: [50000, 500000, 1], extreme: [100000, 1000000, 1], interleaved: [20000, 500000, 1],
};
async function measure(name: string) {
  const [channels, eligible, copies] = profiles[name];
  const start = performance.now();
  const sink = new XmltvBlocks();
  for (let i = 0; i < eligible; i++) {
    const id = name === 'interleaved' ? i % channels : Math.floor(i * channels / eligible);
    sink.programme('c' + String(id), {
      start: new Date(i * 1000), stop: new Date(i * 1000 + 1000),
      title: 'item ' + String(i), description: 'details '.repeat(name === 'dense' ? 40 : 14) + String(i),
      icon: '', category: 'abc',
    });
  }
  const packed = sink.finish({ channels: {}, programmes: {} });
  const parsed = await unpackEpgSliced(packed, () => Promise.resolve(), 10, undefined, eligible);
  const runs = programmeRunsOf(parsed.programmes);
  const ids = runs.ids();
  const retained = ids.reduce((n, id) => n + runs.count(id), 0);
  const filtered = runs.subset(new Set(channels === 1 ? ids : ids.slice(1)));
  const next = packEpg({ ...parsed, programmes: filtered.programmes });
  const key = 'http://host/a';
  const ref = { store: 'epg-cache', key, timestamp: 1 } as const;
  const index = buildSourceIndex(ref, { url: key, timestamp: 1, data: next });
  const searchable = index.length;
  let maxChars = 0;
  for (const block of packed.programmes) maxChars = Math.max(maxChars, expandText(block.slice(1)).length);
  if (retained !== eligible || searchable !== retained - (channels === 1 ? 0 : runs.count(ids[0]))) throw Error('Coverage');
  process.stdout.write(JSON.stringify({
    name, eligible, retained, searchableAfterFilter: searchable, channelReferences: copies * channels,
    maxChars, pagedAfterFilter: !!index.pages, flatSearchChars: index.text.length,
    beforeBytes: Buffer.byteLength(JSON.stringify(packed)), afterBytes: Buffer.byteLength(JSON.stringify(next)),
    ms: Math.round(performance.now() - start), maxRss: process.resourceUsage().maxRSS,
  }) + '\n');
}
void measure(process.argv[2] || 'shared');
