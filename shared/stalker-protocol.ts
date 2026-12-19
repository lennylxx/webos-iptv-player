// Pure protocol helpers for a Stalker / Ministra middleware portal. Nothing
// here does I/O: the stateful client composes these with a transport that can
// send the `Cookie: mac=...` header (the bundled service, not the page).

export interface StalkerCredentials {
  /** Portal address as the user enters it, e.g. `http://host/c/`. */
  portalUrl: string;
  /** Device MAC address, `00:1A:79:xx:xx:xx` style. */
  mac: string;
}

export interface StalkerChannel {
  id: string;
  name: string;
  number: number;
  logo: string;
  genreId: string;
  /** Raw `cmd` from the portal, e.g. `ffmpeg http://localhost/ch/123`. */
  cmd: string;
  /** EPG id (`xmltvid`), when the portal provides one. */
  epgId: string;
  archive: boolean;
  archiveDays: number;
}

export interface StalkerGenre {
  id: string;
  title: string;
}

export interface StalkerProgram {
  title: string;
  description: string;
  /** Unix seconds. */
  start: number;
  stop: number;
}

const MAC_RE = /^[0-9A-F]{2}(?::[0-9A-F]{2}){5}$/;

const STB_USER_AGENT =
  'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG250 stbapp ver: 2 rev: 250 Safari/533.3';

function toStr(v: unknown): string {
  return v === null || v === undefined ? '' : String(v);
}

function toInt(v: unknown): number {
  const n = Number(v);
  return isFinite(n) ? Math.floor(n) : 0;
}

/** Upper-cases and colon-separates a MAC; returns null when it is not valid. */
export function normalizeStalkerMac(input: string): string | null {
  const hex = input.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (hex.length !== 12) return null;
  const mac = hex.replace(/(..)(?!$)/g, '$1:');
  return MAC_RE.test(mac) ? mac : null;
}

/** `scheme://host[:port][/path]` with a default http scheme and no trailing slash. */
export function normalizeStalkerPortalUrl(input: string): string {
  let s = input.trim();
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  return s.replace(/[?#].*$/, '').replace(/\/+$/, '');
}

/**
 * Candidate API endpoints, most likely first. A `/c` portal page fronts
 * `stalker_portal/server/load.php`; a bare host usually serves `portal.php`.
 */
export function stalkerApiCandidates(portalUrl: string): string[] {
  const base = normalizeStalkerPortalUrl(portalUrl);
  if (/\/(?:server\/load|portal)\.php$/i.test(base)) return [base];
  const root = base.replace(/\/c$/i, '');
  const out: string[] = [];
  const add = (u: string): void => { if (out.indexOf(u) < 0) out.push(u); };
  if (/\/c$/i.test(base)) {
    add(root + '/server/load.php');
    add(root + '/portal.php');
  } else if (/\/stalker_portal$/i.test(base)) {
    add(base + '/server/load.php');
  } else {
    add(base + '/stalker_portal/server/load.php');
    add(base + '/portal.php');
    add(base + '/server/load.php');
  }
  return out;
}

export function stalkerHeaders(mac: string, token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Cookie': `mac=${mac}; stb_lang=en; timezone=GMT`,
    'User-Agent': STB_USER_AGENT,
    'X-User-Agent': 'Model: MAG250; Link: WiFi',
    'Accept': '*/*',
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
}

export type StalkerAction =
  | { type: 'stb'; action: 'handshake' }
  | { type: 'stb'; action: 'get_profile' }
  | { type: 'itv'; action: 'get_genres' }
  | { type: 'itv'; action: 'get_all_channels' }
  | { type: 'itv'; action: 'create_link'; cmd: string }
  | { type: 'itv'; action: 'get_short_epg'; channelId: string; size?: number };

export function stalkerRequestUrl(apiUrl: string, a: StalkerAction): string {
  const q: string[] = [`type=${a.type}`, `action=${a.action}`];
  if (a.action === 'handshake') q.push('token=');
  if (a.action === 'create_link') {
    q.push(`cmd=${encodeURIComponent(a.cmd)}`, 'forced_storage=undefined', 'disable_ad=0');
  }
  if (a.action === 'get_short_epg') {
    q.push(`ch_id=${encodeURIComponent(a.channelId)}`, `size=${String(a.size || 10)}`);
  }
  q.push('JsHttpRequest=1-xml');
  return `${apiUrl}${apiUrl.indexOf('?') >= 0 ? '&' : '?'}${q.join('&')}`;
}

/** Unwraps the `{ "js": ... }` envelope; null when the body is not one. */
export function parseStalkerEnvelope(text: string): unknown {
  let body: unknown;
  try {
    body = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || !('js' in body)) return null;
  return (body as { js: unknown }).js;
}

export function parseStalkerHandshake(js: unknown): string | null {
  if (!js || typeof js !== 'object') return null;
  const token = toStr((js as { token?: unknown }).token).trim();
  return token || null;
}

function dataArray(js: unknown): unknown[] {
  if (Array.isArray(js)) return js;
  if (js && typeof js === 'object') {
    const data = (js as { data?: unknown }).data;
    if (Array.isArray(data)) return data;
  }
  return [];
}

export function parseStalkerGenres(js: unknown): StalkerGenre[] {
  const out: StalkerGenre[] = [];
  for (const row of dataArray(js)) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const id = toStr(r.id);
    // "*" is the portal's own "All" pseudo-genre.
    if (!id || id === '*') continue;
    out.push({ id, title: toStr(r.title) || toStr(r.name) || id });
  }
  return out;
}

export function parseStalkerChannels(js: unknown): StalkerChannel[] {
  const out: StalkerChannel[] = [];
  for (const row of dataArray(js)) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const id = toStr(r.id);
    const cmd = toStr(r.cmd).trim();
    if (!id || !cmd) continue;
    out.push({
      id,
      name: toStr(r.name).trim() || id,
      number: toInt(r.number),
      logo: toStr(r.logo),
      genreId: toStr(r.tv_genre_id),
      cmd,
      epgId: toStr(r.xmltvid),
      archive: toInt(r.tv_archive) === 1 || toInt(r.tv_archive_duration) > 0,
      archiveDays: toInt(r.tv_archive_duration),
    });
  }
  return out;
}

export function parseStalkerShortEpg(js: unknown): StalkerProgram[] {
  const out: StalkerProgram[] = [];
  for (const row of dataArray(js)) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const start = toInt(r.start_timestamp);
    const stop = toInt(r.stop_timestamp);
    if (start <= 0 || stop <= start) continue;
    out.push({
      title: toStr(r.name).trim(),
      description: toStr(r.descr),
      start,
      stop,
    });
  }
  return out;
}

/** Drops the player hint prefix (`ffmpeg `, `auto `, ...) from a `cmd`. */
export function stripStalkerCmdPrefix(cmd: string): string {
  const m = /^\s*(?:[a-z0-9_]+\s+)?(https?:\/\/\S+)/i.exec(cmd);
  return m ? m[1] : '';
}

/**
 * A `cmd` that points at the portal's own placeholder host (`localhost`) or a
 * `/ch/<id>` path is only a handle: it must go through `create_link` to get a
 * playable, short-lived URL.
 */
export function stalkerCmdNeedsLink(cmd: string): boolean {
  const url = stripStalkerCmdPrefix(cmd);
  if (!url) return true;
  return /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//i.test(url) || /\/ch\/\d+(?:[?#]|$)/.test(url);
}

/** The playable URL from a `create_link` reply, or null when it carries none. */
export function parseStalkerCreateLink(js: unknown): string | null {
  if (!js || typeof js !== 'object') return null;
  const url = stripStalkerCmdPrefix(toStr((js as { cmd?: unknown }).cmd));
  return url || null;
}
