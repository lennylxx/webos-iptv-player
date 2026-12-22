import { bytesToMiB, listEnv, positiveIntegerEnv } from '../shared/helpers.ts';


export type InteractiveFlow =
  | 'm3u'
  | 'm3uWarm'
  | 'xtreamMovies'
  | 'xtreamMoviesWarm'
  | 'searchCold'
  | 'searchSteady'
  | 'searchSteadyWarm';

export interface InteractiveNetwork {
  bytesPerSecond: number;
  rttMs: number;
}

export interface InteractiveDevice {
  cpuRate: number;
  idbReadMs: number;
  idbCommitMs: number;
}

export interface InteractiveFixtureOptions {
  liveEntries: number;
  movies: number;
  series: number;
  posterBase?: string;
  categories: number;
  m3uChannels: number;
  epgProgrammes: number;
  epgChannels?: number;
  programmeTotal?: number;
  exportMovies?: number;
  exportSeries?: number;
  compactLive?: boolean;
  /** Put wide names and per-channel headers on different Live rows. */
  mixedLive?: boolean;
  /** Extra `#EXTM3U` header attributes, e.g. playlist-wide catch-up. */
  m3uHeader?: string;
}

export interface InteractiveFixtureSummary extends InteractiveFixtureOptions {
  m3uMiB: number;
  xtreamPlaylistMiB: number;
  epgMiB: number;
  liveStreamsMiB: number;
  vodMiB: number;
  seriesMiB: number;
}

export interface InteractiveServer {
  origin: string;
  stats: {
    requests: number;
    bytes: number;
    byRoute: Record<string, number>;
    timeline: Record<string, Record<string, number>>;
  };
  fixture: InteractiveFixtureSummary;
  changeGuideTitle(): void;
  setNetwork(network: InteractiveNetwork): void;
  close(): Promise<void>;
}

// Time-to-interactive after a cold launch over a very large provider: when a
// user can first operate Live (M3U and Xtream), Movies, and Search. The
// fixture server and the in-page probe are shared by the desktop and TV
// runners. Browser functions run in the app page via `fn.toString()`, so they
// stay self-contained.

// A `Warm` flow first launches once at full CPU speed to fill the playlist,
// EPG, and catalog caches, then measures a second launch that boots from them.
export const INTERACTIVE_FLOWS: InteractiveFlow[] = [
  'm3u',
  'm3uWarm',
  'xtreamMovies',
  'xtreamMoviesWarm',
  'searchCold',
  'searchSteady',
  'searchSteadyWarm',
];

export function interactiveBaseFlow(flow: InteractiveFlow) {
  return flow.endsWith('Warm') ? flow.slice(0, -'Warm'.length) as InteractiveFlow : flow;
}

// rttMs delays each response's headers, as a round trip to a remote
// provider would; the `-rtt` profiles are opt-in via BENCHMARK_INTERACTIVE_NETWORKS.
export const INTERACTIVE_NETWORKS: Record<string, InteractiveNetwork> = {
  unthrottled: { bytesPerSecond: 0, rttMs: 0 },
  '50mbps': { bytesPerSecond: 50_000_000 / 8, rttMs: 0 },
  '50mbps-rtt50': { bytesPerSecond: 50_000_000 / 8, rttMs: 50 },
  '50mbps-rtt150': { bytesPerSecond: 50_000_000 / 8, rttMs: 150 },
};

export const INTERACTIVE_DEFAULT_NETWORKS = ['unthrottled', '50mbps'];

export function includesFlow(network: string, flow: string, warmNetwork?: string, networkedWarmFlows?: string[]) {
  return !warmNetwork || network === warmNetwork || !flow.endsWith('Warm') || !!networkedWarmFlows?.includes(flow);
}

export function interactiveWorkload() {
  const networks = listEnv('BENCHMARK_INTERACTIVE_NETWORKS', INTERACTIVE_DEFAULT_NETWORKS);
  const flows = listEnv('BENCHMARK_INTERACTIVE_FLOWS', INTERACTIVE_FLOWS) as InteractiveFlow[];
  if (!networks.length || !flows.length) throw new Error('Missing interactive networks or flows');
  for (const network of networks) {
    if (!Object.keys(INTERACTIVE_NETWORKS).includes(network)) throw new Error(`Unknown network ${network}`);
  }
  for (const flow of flows) {
    if (!INTERACTIVE_FLOWS.includes(flow)) throw new Error(`Unknown interactive flow ${flow}`);
  }
  const rounds = positiveIntegerEnv('BENCHMARK_INTERACTIVE_RUNS', 5);
  return {
    networks, flows, rounds,
    minRounds: process.env.BENCHMARK_INTERACTIVE_RUNS === undefined ? 3 : rounds,
    warmNetwork: process.env.BENCHMARK_INTERACTIVE_NETWORKS === undefined && flows.some(flow => flow.endsWith('Warm'))
      ? INTERACTIVE_DEFAULT_NETWORKS[0] : undefined,
    fixture: {
      liveEntries: positiveIntegerEnv('BENCHMARK_INTERACTIVE_LIVE', 50_000),
      movies: positiveIntegerEnv('BENCHMARK_INTERACTIVE_MOVIES', 200_000),
      series: positiveIntegerEnv('BENCHMARK_INTERACTIVE_SERIES', 200_000),
      categories: positiveIntegerEnv('BENCHMARK_INTERACTIVE_CATEGORIES', 5_000),
      m3uChannels: positiveIntegerEnv('BENCHMARK_INTERACTIVE_M3U_CHANNELS', 200_000),
      epgProgrammes: positiveIntegerEnv('BENCHMARK_INTERACTIVE_EPG_PROGRAMMES', 2),
      ...(process.env.BENCHMARK_INTERACTIVE_M3U_HEADER
        ? { m3uHeader: process.env.BENCHMARK_INTERACTIVE_M3U_HEADER } : {}),
    },
  };
}

// Desktop stand-ins for TV hardware, calibrated on a desktop host. CPU throttling
// slows the renderer but not the browser-process IndexedDB backend, so each
// profile also delays IndexedDB by the host's own cost (about 0.07ms per read
// and 0.3ms per write commit) times (cpuRate - 1).
// - c5: an OLED C5 (webOS 25) measured about 14x slower than that host across the
//   performance suite, including its unthrottled large-playlist load.
// - webos4: a 2018 entry model; A53-class cores put the CPU gap near 20x.
//   Unmeasured, so treat it as a lower bound.
export const INTERACTIVE_DEVICES: Record<string, InteractiveDevice> = {
  c5: { cpuRate: 14, idbReadMs: 1, idbCommitMs: 4 },
  webos4: { cpuRate: 20, idbReadMs: 1.5, idbCommitMs: 6 },
};

// Chromium before M124 syncs every IndexedDB commit that wrote data
// (LevelDB sync writes -> fdatasync), but Playwright's IndexedDB lives in
// memory. Synchronous LevelDB inserts on phone eMMC take about 2ms; 5ms is an
// unmeasured TV estimate, overridable with
// BENCHMARK_INTERACTIVE_IDB_FSYNC_MS.
export const INTERACTIVE_FSYNC_MS = 5;

// Synthetic needle titles: one channel, movie, and series sit at the very end
// of their catalogs, so the first Search candidate needs the whole index.
export const INTERACTIVE_NEEDLE = 'needle';

// Avoid retaining millions of string fragments alongside the assembled fixture.
function textBlocks() {
  const parts: string[] = [];
  const blocks: Buffer[] = [];
  function flush() {
    if (parts.length) blocks.push(Buffer.from(parts.join('')));
    parts.length = 0;
  }
  return {
    push(text: string) {
      parts.push(text);
      if (parts.length === 4096) flush();
    },
    finish() {
      flush();
      const data = Buffer.concat(blocks);
      blocks.length = 0;
      return data;
    },
  };
}

// Builds every response once; the runs then only pay for serving bytes.
export function generateInteractiveFixture(origin: string, options: InteractiveFixtureOptions) {
  const {
    liveEntries, movies, series, categories, m3uChannels, epgProgrammes,
  } = options;
  const pad = (value: number, width = 6) => String(value).padStart(width, '0');
  const category = (index: number) => index % categories;
  const categoryName = (prefix: string, index: number) => `${prefix} ${pad(index, 4)}`;
  const named = (prefix: string, index: number, total: number) => (
    index === total - 1
      ? `${prefix} ${pad(index)} ${INTERACTIVE_NEEDLE}`
      : `${prefix} ${pad(index)}`
  );
  const liveId = (index: number) => String(index + 1);
  const epgChannels = options.epgChannels ?? liveEntries;
  const guideId = (index: number) => 'ch' + String(index % epgChannels);
  const movieId = (index: number) => String(1_000_000 + index);
  const seriesId = (index: number) => String(2_000_000 + index);
  const now = Date.now();

  const categoryList = (prefix: string) => Buffer.from(JSON.stringify(
    Array.from({ length: categories }, (_, index) => ({
      category_id: String(index),
      category_name: categoryName(prefix, index),
      parent_id: 0,
    })),
  ));

  const liveParts = [];
  for (let index = 0; index < liveEntries; index++) {
    liveParts.push(JSON.stringify({
      num: options.compactLive ? undefined : index + 1,
      name: named('Channel', index, liveEntries),
      stream_type: options.compactLive ? undefined : 'live',
      stream_id: liveId(index),
      stream_icon: options.compactLive ? undefined : `${origin}/img/l${liveId(index)}.png`,
      epg_channel_id: guideId(index),
      category_id: String(category(index)),
      // A quarter of the channels keep a week of catch-up, as panels often do.
      tv_archive: index % 4 === 0 ? 1 : 0,
      tv_archive_duration: index % 4 === 0 ? '7' : '0',
    }));
  }

  const buckets = (count: number, build: (index: number) => string) => {
    return Array.from({ length: categories }, (_, id) => {
      const items = [];
      for (let index = id; index < count; index += categories) items.push(build(index));
      return Buffer.from(`[${items.join(',')}]`);
    });
  };
  const added = String(Math.floor(now / 1000) - 86_400);
  const posterBase = options.posterBase ?? `${origin}/img/`;
  const vodByCategory = buckets(movies, index => JSON.stringify({
    num: index + 1,
    name: named('Movie', index, movies),
    stream_type: 'movie',
    stream_id: movieId(index),
    stream_icon: `${posterBase}m${movieId(index)}.png`,
    rating: '7.1',
    added,
    category_id: String(category(index)),
    container_extension: 'mp4',
  }));
  const seriesByCategory = buckets(series, index => JSON.stringify({
    num: index + 1,
    name: named('Series', index, series),
    series_id: seriesId(index),
    cover: `${posterBase}s${seriesId(index)}.png`,
    rating: '7.1',
    last_modified: added,
    category_id: String(category(index)),
  }));

  // get.php lists Live, movies, and series like a provider's full export.
  // The panel's url-tvg is the same feed the app derives from the account.
  const xtreamLines = textBlocks();
  xtreamLines.push(`#EXTM3U url-tvg="${origin}/xmltv.php?username=u&password=p"\n`);
  for (let index = 0; index < liveEntries; index++) {
    const name = (options.mixedLive && index % 10 === 0 ? '频道 ' : '') + named('Channel', index, liveEntries);
    xtreamLines.push(
      `#EXTINF:-1 tvg-id="${guideId(index)}" tvg-name="${name}" `
        + `tvg-logo="${origin}/img/l${liveId(index)}.png" `
        + `group-title="${categoryName('Live', category(index))}",${name}\n`
        + (options.mixedLive && index % 10 === 1 ? '#EXTVLCOPT:http-user-agent=Agent\n' : '')
        + `${origin}/live/u/p/${liveId(index)}.ts\n`,
    );
  }
  const exportMovies = options.exportMovies ?? movies;
  const exportSeries = options.exportSeries ?? series;
  for (let index = 0; index < exportMovies; index++) {
    xtreamLines.push(
      `#EXTINF:-1 tvg-name="${named('Movie', index, exportMovies)}" `
        + `tvg-logo="${origin}/img/m${movieId(index)}.png" `
        + `group-title="${categoryName('Movies', category(index))}",${named('Movie', index, exportMovies)}\n`
        + `${origin}/movie/u/p/${movieId(index)}.mp4\n`,
    );
  }
  for (let index = 0; index < exportSeries; index++) {
    xtreamLines.push(
      `#EXTINF:-1 tvg-name="${named('Series', index, exportSeries)} S01 E01" `
        + `tvg-logo="${origin}/img/s${seriesId(index)}.png" `
        + `group-title="${categoryName('Series', category(index))}",${named('Series', index, exportSeries)} S01 E01\n`
        + `${origin}/series/u/p/${seriesId(index)}.mkv\n`,
    );
  }

  const xtreamPlaylist = xtreamLines.finish();
  const m3uHeader = options.m3uHeader ? ` ${options.m3uHeader}` : '';
  // One guide cache key lets the TV clean both formats under one backup.
  const m3uLines = [`#EXTM3U url-tvg="${origin}/xmltv.php?username=u&password=p"${m3uHeader}\n`];
  for (let index = 0; index < m3uChannels; index++) {
    m3uLines.push(
      `#EXTINF:-1 tvg-id="ch${String(index)}" tvg-logo="${origin}/img/l${String(index)}.png" `
        + `group-title="${categoryName('Group', category(index))}",${named('Channel', index, m3uChannels)}\n`
        + `${origin}/stream/${String(index)}.ts\n`,
    );
  }

  const slotMs = 2 * 60 * 60 * 1000;
  const firstSlot = Math.floor(now / slotMs) * slotMs - Math.floor(epgProgrammes / 2) * slotMs;
  const two = (value: number) => String(value).padStart(2, '0');
  const xmltvTime = (value: number) => {
    const date = new Date(value);
    return `${String(date.getUTCFullYear())}${two(date.getUTCMonth() + 1)}`
      + `${two(date.getUTCDate())}${two(date.getUTCHours())}`
      + `${two(date.getUTCMinutes())}00 +0000`;
  };
  const slotTimes = Array.from({ length: epgProgrammes + 1 }, (_, slot) =>
    xmltvTime(firstSlot + slot * slotMs));
  const epgParts = textBlocks();
  epgParts.push('<?xml version="1.0" encoding="UTF-8"?>\n<tv>\n');
  for (let index = 0; index < epgChannels; index++) {
    // Name matches keep alternate feeds through XMLTV filtering; Search selects the exact ID.
    const name = named('Channel', index % liveEntries, liveEntries);
    epgParts.push(
      `<channel id="ch${String(index)}"><display-name>${name}`
        + '</display-name></channel>\n',
    );
  }
  for (let index = 0; index < epgChannels; index++) {
    for (let slot = 0; slot < epgProgrammes; slot++) {
      if (options.programmeTotal !== undefined && slot * epgChannels + index >= options.programmeTotal) break;
      epgParts.push(
        `<programme start="${slotTimes[slot]}" stop="${slotTimes[slot + 1]}" channel="ch${String(index)}">`
          + `<title>Program ${String(index)}-${String(slot)}</title>`
          + `<desc>Synthetic episode ${String(slot)} of channel ${String(index)}.</desc>`
          + '</programme>\n',
      );
    }
  }
  epgParts.push('</tv>\n');

  const result = {
    account: Buffer.from(JSON.stringify({
      user_info: {
        auth: 1,
        status: 'Active',
        exp_date: null,
        max_connections: 1,
        active_cons: 0,
        allowed_output_formats: ['m3u8', 'ts'],
      },
      server_info: { timezone: 'UTC' },
    })),
    liveStreams: Buffer.from(`[${liveParts.join(',')}]`),
    liveCategories: categoryList('Live'),
    vodCategories: categoryList('Movies'),
    seriesCategories: categoryList('Series'),
    vodByCategory,
    seriesByCategory,
    xtreamPlaylist,
    m3u: Buffer.from(m3uLines.join('')),
    epg: epgParts.finish(),
  };
  const sum = (buffers: Buffer[]) => buffers.reduce((total, buffer) => total + buffer.byteLength, 0);
  const summary: InteractiveFixtureSummary = {
    liveEntries,
    movies,
    series,
    categories,
    m3uChannels,
    epgProgrammes,
    m3uMiB: bytesToMiB(result.m3u.byteLength),
    xtreamPlaylistMiB: bytesToMiB(result.xtreamPlaylist.byteLength),
    epgMiB: bytesToMiB(result.epg.byteLength),
    liveStreamsMiB: bytesToMiB(result.liveStreams.byteLength),
    vodMiB: bytesToMiB(sum(vodByCategory)),
    seriesMiB: bytesToMiB(sum(seriesByCategory)),
  };
  return { ...result, summary };
}

export function interactivePlaylists(origin: string, flow: InteractiveFlow) {
  if (interactiveBaseFlow(flow) === 'm3u') {
    return [{ id: 'interactive-m3u', name: 'Interactive', url: `${origin}/list.m3u`, source: 'url' }];
  }
  return [{
    id: 'interactive-xtream',
    name: 'Interactive',
    url: origin,
    source: 'xtream',
    xtream: { username: 'u', password: 'p', liveOutput: 'ts' },
  }];
}
