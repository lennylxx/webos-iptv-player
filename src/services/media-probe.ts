import { parseMp4Info } from '../../shared/mp4-info';
import { Mp4Movie, type Mp4SubtitleIndex } from '../../shared/mp4-subtitles';
import type { EmbeddedAudioTrack } from '../../shared/inspection';
import { parseMkvInfo } from '../../shared/mkv-info';
import { vodInspectionMode } from '../utils/url';
import { getCachedCatalog, setCachedCatalog } from './idb-cache';
import type { MediaInfo } from '../../shared/media-info';
import { createLogger } from '../utils/logger';
import { FetchSession } from '../utils/fetch-session';
import { stableStreamUrl } from '../utils/channel-identity';
import { contentHash } from './llm/hash';

const log = createLogger('MediaProbe');

// Header-only ranges. The MP4/MKV metadata we read lives near the front (fast-
// start moov, or the EBML Tracks element). MP4 also allows moov at the end, so a
// single tail range is the fallback. Two 2 MB ranges cap the one-time download
// at ~4 MB; the media itself streams independently on the <video> element.
export const FRONT_BYTES = 2 * 1024 * 1024;
export const TAIL_BYTES = 2 * 1024 * 1024;
// Bound each range request. The probe is best-effort background work off the
// playback path, so a slow/hung origin must not leave a fetch pending forever —
// a miss just drops the OSD badges (the element's resolution still shows).
export const PROBE_TIMEOUT = 15000;

type Parser = (bytes: Uint8Array) => MediaInfo | null;
export type ProbedMedia = MediaInfo & { mp4Tracks?: Mp4SubtitleIndex[]; audioTracks?: EmbeddedAudioTrack[] };

function parseHeader(parser: Parser, bytes: Uint8Array, partial: boolean): ProbedMedia | null {
  if (parser !== parseMp4Info) return parser(bytes);
  const movie = new Mp4Movie((data, start, end) => new TextDecoder().decode(
    data.subarray(start, Math.min(end, start + 512))).split('\0')[0]);
  const info = parseMp4Info(bytes, movie);
  if (!info) return null;
  const tracks = movie.tracks;
  return { ...info, ...(partial && tracks.length ? { mp4Tracks: tracks } : {}),
    ...(movie.audioTracks.length ? { audioTracks: movie.audioTracks } : {}) };
}

function parserFor(url: string): Parser | null {
  switch (vodInspectionMode(url)) {
    case 'mp4':
      return parseMp4Info;
    case 'mkv':
    case 'webm':
      return parseMkvInfo;
    default:
      return null;
  }
}

// Read up to `maxBytes` from `url` starting at `start`, tolerant of servers that
// mishandle Range. It sends an open-ended `bytes=start-` (what the media element
// itself sends, so a strict server can't 416 on an end past EOF) and streams only
// the prefix it needs, bounded by an abort timeout. A 206 is always accepted; a
// 200 (Range ignored) is accepted only when `acceptFull` — for the front read,
// where the header we want is still at the start. The tail read forbids it,
// because a range-ignoring full response is the front, not the tail.
async function fetchRange(
  url: string,
  start: number,
  maxBytes: number,
  acceptFull: boolean,
): Promise<{ bytes: Uint8Array; total: number; partial: boolean } | null> {
  const session = new FetchSession(url, { timeout: PROBE_TIMEOUT });
  try {
    const res = await session.open({ headers: { Range: `bytes=${start}-` } });
    if (res.status !== 206 && !(acceptFull && res.status === 200)) return null;
    const contentRange = res.headers.get('Content-Range') ?? '';
    const total = parseInt(contentRange.split('/')[1] ?? '', 10);
    // Only the prefix; close() releases the connection, as a range-ignoring
    // 200 would otherwise download the whole file.
    const bytes = await session.readPrefix(maxBytes);
    if (!bytes.length) return null;
    return { bytes, total: Number.isFinite(total) ? total : 0, partial: res.status === 206 };
  } finally {
    session.close();
  }
}

// Read codec/fps/HDR (and resolution) from a VOD container header. Fetches at
// most a 2 MB front range plus, for MP4 with moov at the end, a 2 MB tail range.
// Caches successful parses per stream in the IndexedDB catalog store. Returns
// null (caller falls back to the element's resolution) for unsupported
// containers, servers without range support, or an unparseable header.
export async function probeMedia(url: string, cacheKey: string, label = ''): Promise<ProbedMedia | null> {
  const parser = parserFor(url);
  if (!parser) return null;

  let source = 'cache';
  const report = (info: ProbedMedia | null, reason: string) => {
    const write = info ? log.info : log.warn;
    write('VOD media probe', 'event=vod.media.probe', label, `container=${vodInspectionMode(url)}`,
      `source=${source}`, `outcome=${info ? 'parsed' : 'failed'}`, `reason=${reason}`,
      `audio=${info?.audioTracks?.length ?? 0}`, `indexed=${info?.mp4Tracks?.length ?? 0}`,
      `resolution=${+!!info?.width}`, `fps=${+!!info?.fps}`, `hdr=${+!!info?.hdr}`);
    return info;
  };

  // Older MP4 probe entries lack default timed text styles.
  if (parser === parseMp4Info) cacheKey += `|mp4-index-v3|${contentHash([stableStreamUrl(url)])}`;
  try {
    const cached = await getCachedCatalog<ProbedMedia>(cacheKey);
    if (cached) return report(cached.data, 'hit');
    source = 'front';
    const front = await fetchRange(url, 0, FRONT_BYTES, true);
    if (!front) return report(null, 'unusable_range');
    // A server ignoring Range can supply metadata but not individual samples.
    let info = parseHeader(parser, front.bytes, front.partial);

    if (!info && parser === parseMp4Info && front.total > front.bytes.length) {
      source = 'tail';
      const start = Math.max(front.bytes.length, front.total - TAIL_BYTES);
      const tail = await fetchRange(url, start, TAIL_BYTES, false);
      if (!tail) return report(null, 'unusable_range');
      info = parseHeader(parser, tail.bytes, tail.partial);
    }

    if (!info) return report(null, 'unparseable');
    let stored = false;
    try {
      stored = (await setCachedCatalog(cacheKey, info, null)) !== null;
    } catch { /* A failed cache write must not discard the parsed header. */ }
    if (!stored) {
      log.warn('VOD media not cached', 'event=vod.media.cache.failed', label,
        `container=${vodInspectionMode(url)}`, 'operation=write');
    }
    return report(info, front.partial ? 'range' : 'range_ignored');
  } catch (err) {
    return report(null, source === 'cache' ? 'cache_read'
      : err instanceof Error && err.name === 'FetchStopError' ? 'timeout' : 'network');
  }
}
