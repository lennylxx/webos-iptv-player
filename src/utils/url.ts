import type { FetchPrefixVerdict } from './fetch-helper';
import type { InspectionMode } from '../../shared/inspection';

// A stream URL's file extension, lowercased (empty if none).
export function extFromUrl(url: string): string {
  return (url.split('?')[0].split('#')[0].match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
}

// Progressive-container MIME by file extension, for VOD played natively on webOS.
// An unknown or extension-less URL returns '', and the caller then omits the
// `type` attribute so the TV sniffs the container itself.
export function containerMime(url: string): string {
  switch (extFromUrl(url)) {
    case 'mp4': case 'm4v': return 'video/mp4';
    case 'ts': return 'video/mp2t';
    // Older webOS versions can reject these MIME declarations before the
    // native pipeline has a chance to inspect the file.
    case 'mkv':
    case 'avi':
    case 'mov':
    case 'webm':
      return '';
    default: return '';
  }
}

// Older webOS versions reject these container MIME declarations before the
// native pipeline inspects the file, so a stream served as one plays with its
// type sniffed, as containerMime() leaves a VOD URL.
const SNIFFED_CONTAINER_MIMES = [
  'video/x-matroska', 'video/webm', 'video/quicktime', 'video/x-msvideo', 'video/avi',
];

export function nativeSourceMime(mime: string): string {
  return SNIFFED_CONTAINER_MIMES.indexOf(mime) >= 0 ? '' : mime;
}

// A single movie file, which a live stream never is, so a playlist channel
// that names one seeks like VOD. `.ts` is out: live streams use it too, so
// the player promotes one only once the TV reports a finite length.
const MOVIE_FILE_EXTENSIONS = ['mp4', 'm4v', 'mkv', 'avi', 'mov', 'webm'];

export function isMovieFileUrl(url: string): boolean {
  return MOVIE_FILE_EXTENSIONS.indexOf(extFromUrl(url)) >= 0;
}

// Identifies the route a stream URL belongs to, for the probed-MIME cache. A
// provider serves one container per route, so the first path segment is enough —
// except that the same route can serve a different container per requested format,
// which lives in the query string (Xtream `output=`, its native `output_format=`
// spelling) or in the last path segment (`/play/ch1/m3u8`). Keeping the format in
// the key stops a `ts` probe from deciding how an `m3u8` request is played.
export function streamRouteKey(url: string): string {
  try {
    const parsed = new URL(url);
    const route = parsed.pathname.split('/').filter(Boolean)[0] ?? '';
    const format = parsed.searchParams.get('output_format') ||
      parsed.searchParams.get('output') ||
      /\/(ts|flv|m3u8?|mpd)$/i.exec(parsed.pathname)?.[1].toLowerCase() || '';
    return `${parsed.origin}/${route}${format ? `?output=${format}` : ''}`;
  } catch {
    return '';
  }
}

// A local proxy URL: /p/<token>/<scheme>/<host><path>.
const PROXIED_PATH = /^\/p\/[^/]*\/(https?)\/([^/?#]+)(.*)$/;

const CATCHUP_TIME_PARAM = /^(?:utc|lutc|archive|archive_end|timeshift|timenow)$/i;

export function diagnosticStreamUrl(url: string): string {
  try {
    const proxied = /^(https?:\/\/[^/]+)(\/p\/.*)$/.exec(url);
    const upstream = proxied ? PROXIED_PATH.exec(proxied[2]) : null;
    if (proxied && upstream) {
      const inner = diagnosticStreamUrl(`${upstream[1]}://${upstream[2]}${upstream[3]}`);
      return `${proxied[1]}/p/***/${upstream[1]}/${inner.replace(/^https?:\/\//, '')}`;
    }
    const parsed = new URL(url);
    if (parsed.username) parsed.username = '***';
    if (parsed.password) parsed.password = '***';

    const parts = parsed.pathname.split('/');
    const route = parts[1]?.toLowerCase();
    if (route === 'live' || route === 'movie' || route === 'series' || route === 'timeshift') {
      if (parts.length > 2) parts[2] = '***';
      if (parts.length > 3) parts[3] = '***';
      parsed.pathname = parts.join('/');
    }

    parsed.searchParams.forEach((value, key) => {
      if (/^(?:start|end|duration|extension|stream)$/i.test(key)) return;
      // Catch-up times are what a position bug report needs, and never secret.
      if (CATCHUP_TIME_PARAM.test(key) && /^\d+$/.test(value)) return;
      parsed.searchParams.set(key, '***');
    });
    return parsed.toString();
  } catch {
    return '(invalid URL)';
  }
}

export function streamUrlMime(url: string): string {
  if (/\.ts(?:[?#]|$)/i.test(url) ||
      /[?&](?:extension|output|output_format)=ts(?:[&#]|$)/i.test(url)) {
    return 'video/mp2t';
  }
  if (/\.flv(?:[?#]|$)/i.test(url) || /[?&]extension=flv(?:[&#]|$)/i.test(url)) {
    return 'video/x-flv';
  }
  if (/\.m3u8?(?:[?#]|$)/i.test(url) ||
      /[?&](?:extension|output|output_format)=m3u8?(?:[&#]|$)/i.test(url)) {
    return 'application/vnd.apple.mpegurl';
  }
  if (/\.mpd(?:[?#]|$)/i.test(url) ||
      /[?&](?:extension|output|output_format)=mpd(?:[&#]|$)/i.test(url)) {
    return 'application/dash+xml';
  }
  return '';
}

export function vodStreamMime(url: string): string {
  const path = url.split(/[?#]/)[0];
  const output = /[?&](?:extension|output|output_format)=([a-z0-9]+)(?:&|$)/i.exec(url.split('#')[0]);
  return streamUrlMime(path) || (output ? streamUrlMime('file.' + output[1]) : '');
}

export function streamMime(contentType: string): string {
  const type = contentType.toLowerCase().split(';')[0].trim();
  if (type.includes('flv')) return 'video/x-flv';
  if (type.includes('mp2t')) return 'video/mp2t';
  if (type.includes('mpegurl') || type.includes('m3u8')) {
    return 'application/vnd.apple.mpegurl';
  }
  if (type.includes('dash+xml') || type.includes('dash.mpd')) {
    return 'application/dash+xml';
  }
  if (/^(?:video|audio)\//.test(type)) return type;
  return '';
}

// An XML prologue, comments and a doctype may precede the root element, and the
// root may carry a namespace prefix.
export function isMpdText(xml: string): boolean {
  let text = xml.replace(/^\uFEFF/, '').replace(/^\s+/, '');
  for (;;) {
    let end = -1;
    if (text.indexOf('<?') === 0) end = text.indexOf('?>') + 2;
    else if (text.indexOf('<!--') === 0) end = text.indexOf('-->') + 3;
    else if (text.indexOf('<!') === 0) end = text.indexOf('>') + 1;
    else break;
    if (end <= 0) return false;
    text = text.slice(end).replace(/^\s+/, '');
  }
  return /^<(?:[A-Za-z0-9_.-]+:)?MPD[\s/>]/.test(text);
}

export function mpdOpeningVerdict(
  bytes: Uint8Array,
  complete: boolean,
): FetchPrefixVerdict {
  let text = new TextDecoder().decode(bytes)
    .replace(/^\uFEFF/, '')
    .replace(/^\s+/, '');
  if (isMpdText(text)) return 'match';
  for (;;) {
    if (!text) return complete ? 'mismatch' : 'undecided';
    let end = -1;
    let closeLength = 0;
    if (text.indexOf('<?') === 0) {
      end = text.indexOf('?>');
      closeLength = 2;
    } else if (text.indexOf('<!--') === 0) {
      end = text.indexOf('-->');
      closeLength = 3;
    } else if (text.indexOf('<!') === 0) {
      end = text.indexOf('>');
      closeLength = 1;
    } else {
      break;
    }
    if (end < 0) return complete ? 'mismatch' : 'undecided';
    text = text.slice(end + closeLength).replace(/^\s+/, '');
    if (isMpdText(text)) return 'match';
  }
  const root = /^<([A-Za-z0-9_.:-]+)([\s/>])/.exec(text);
  if (root) {
    return /^(?:[A-Za-z0-9_.-]+:)?MPD$/.test(root[1]) ? 'match' : 'mismatch';
  }
  return !complete && text.indexOf('<') === 0 ? 'undecided' : 'mismatch';
}

export function sniffStreamContentType(contentType: string, prefix: Uint8Array): string {
  const type = contentType.toLowerCase().split(';')[0].trim();
  const genericXml = type === 'application/xml' || type === 'text/xml';
  if (type !== 'application/octet-stream' && !genericXml) return type;

  const packetSizes = [188, 192, 204];
  for (const packetSize of packetSizes) {
    for (let offset = 0; offset + packetSize * 2 < prefix.length; offset++) {
      if (prefix[offset] === 0x47 &&
          prefix[offset + packetSize] === 0x47 &&
          prefix[offset + packetSize * 2] === 0x47) {
        return 'video/mp2t';
      }
    }
  }

  const text = new TextDecoder().decode(prefix.slice(0, 7));
  if (text === '#EXTM3U') return 'application/vnd.apple.mpegurl';
  return isMpdText(new TextDecoder().decode(prefix.slice(0, 512)))
    ? 'application/dash+xml'
    : type;
}

export function vodInspectionMode(url: string): InspectionMode | null {
  switch (extFromUrl(url)) {
    case 'mp4': case 'm4v': case 'mov': return 'mp4';
    case 'webm': return 'webm';
    case 'mkv': return 'mkv';
    default: return null;
  }
}
