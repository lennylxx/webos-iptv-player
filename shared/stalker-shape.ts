/**
 * What a portal cmd or stream link looks like with its values hidden: enough
 * to tell a channel template from a real stream address, with no portal, MAC,
 * token or account in it, so it can go in a log.
 *
 *   ffrt http://localhost/ch/1234
 *     -> ffrt http://localhost/ch/N
 *   ffmpeg http://203.0.113.9/play/live.php?mac=00:1A:79:00:00:01&stream=&extension=ts&play_token=abc
 *     -> ffmpeg http://<host>/play/live.php?mac=*&stream=&extension=ts&play_token=*
 *
 * An empty query value stays empty, since "the portal left it blank" is often
 * the whole story.
 */

// Path segments that name a kind of endpoint rather than a person or a stream.
const KNOWN_SEGMENTS = [
  'c', 'ch', 'hls', 'link', 'live', 'live.php', 'load.php', 'movie', 'play', 'portal.php',
  'series', 'server', 'stalker_portal', 'storage', 'stream', 'streaming', 'timeshift',
];

const MAX_LENGTH = 200;
const URL_SHAPE = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/;

function segmentShape(segment: string): string {
  if (!segment) return '';
  const numeric = /^\d+(\.[A-Za-z0-9]{1,5})?$/.exec(segment);
  if (numeric) return 'N' + (numeric[1] || '');
  return KNOWN_SEGMENTS.indexOf(segment.toLowerCase()) >= 0 ? segment : '*';
}

function queryShape(query: string): string {
  const pairs = query.slice(1).split('&').map((pair) => {
    const at = pair.indexOf('=');
    const name = at < 0 ? pair : pair.slice(0, at);
    const shown = /^[A-Za-z_]{1,24}$/.test(name) ? name : '*';
    if (at < 0) return shown;
    return shown + '=' + (pair.length > at + 1 ? '*' : '');
  });
  return '?' + pairs.join('&');
}

export function cmdShape(text: string): string {
  const match = /^\s*(?:([A-Za-z0-9_]{1,12})\s+)?(\S*)/.exec(text);
  if (!match || !match[2]) return '';
  const prefix = match[1] ? match[1] + ' ' : '';
  const url = URL_SHAPE.exec(match[2]);
  if (!url) return '<text>';
  const host = /^localhost(:\d+)?$/i.test(url[2]) ? url[2].toLowerCase().replace(/\d+/, 'N') : '<host>';
  const path = url[3].split('/').map(segmentShape).join('/');
  const query = url[4] ? queryShape(url[4]) : '';
  return (prefix + url[1].toLowerCase() + host + path + query).slice(0, MAX_LENGTH);
}
