import { readMediaRange } from '../utils/media-range';
import { parseMp4Info } from '../parsers/mp4-info';
import { parseMkvInfo } from '../parsers/mkv-info';
import { extFromUrl } from '../utils/url';
import { getCachedCatalog, setCachedCatalog } from './idb-cache';
import type { MediaInfo } from '../utils/stream-info';
import { createLogger } from '../utils/logger';
import { FetchSession } from '../utils/fetch-session';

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

function parserFor(url: string): Parser | null {
  switch (extFromUrl(url)) {
    case 'mp4':
    case 'm4v':
    case 'mov':
      return parseMp4Info;
    case 'mkv':
    case 'webm':
      return parseMkvInfo;
    default:
      return null;
  }
}

// Open-ended ranges also work with servers that reject an end past EOF.
async function fetchRange(
  url: string,
  start: number,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; total: number } | null> {
  const session = new FetchSession(url, { timeout: PROBE_TIMEOUT, signal });
  try {
    const res = await session.open({ headers: { Range: `bytes=${start}-` } });
    return await readMediaRange(session, res, start, maxBytes);
  } finally {
    session.close();
  }
}

// Read codec/fps/HDR (and resolution) from a VOD container header. Fetches at
// most a 2 MB front range plus, for MP4 with moov at the end, a 2 MB tail range.
// Caches successful parses per stream in the IndexedDB catalog store. Returns
// null (caller falls back to the element's resolution) for unsupported
// containers, servers without range support, or an unparseable header.
export async function probeMedia(
  url: string, cacheKey: string, options: { signal?: AbortSignal; cacheOnly?: boolean; shared?: MediaInfo | null } = {},
): Promise<MediaInfo | null> {
  const { signal } = options;
  if (signal?.aborted) return null;
  const parser = parserFor(url);
  if (!parser) { log.debug('unsupported container', extFromUrl(url) || '(none)', cacheKey); return null; }

  try {
    const cached = await getCachedCatalog<MediaInfo>(cacheKey);
    if (signal?.aborted) return null;
    if (cached) { log.debug('cache hit', cacheKey); return cached.data; }
    if (options.shared) {
      await setCachedCatalog(cacheKey, options.shared, null);
      return options.shared;
    }
    if (options.cacheOnly) return null;
    const front = await fetchRange(url, 0, FRONT_BYTES, signal);
    if (!front) { log.warn('no usable range response', cacheKey); return null; }
    let info = parser(front.bytes);

    if (!info && parser === parseMp4Info && front.total > front.bytes.length) {
      const start = Math.max(front.bytes.length, front.total - TAIL_BYTES);
      const tail = await fetchRange(url, start, TAIL_BYTES, signal);
      if (tail) info = parseMp4Info(tail.bytes);
    }

    if (!info) { log.warn('unparseable header', extFromUrl(url), cacheKey); return null; }
    await setCachedCatalog(cacheKey, info, null);
    log.debug('probed', cacheKey, info.videoCodec || '?', `${info.width}x${info.height}`, info.hdr || '');
    return info;
  } catch (err) {
    if (!signal?.aborted) log.warn('probe failed:', err);
    return null;
  }
}
