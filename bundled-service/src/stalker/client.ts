/**
 * Stalker / Ministra portal client for the bundled service. The page cannot
 * send the `Cookie: mac=...` or User-Agent a portal expects, so the app asks
 * here. One session (API endpoint + token) is kept in memory per portal and
 * MAC; a refused token is renewed once. http portals only: the service does
 * not verify TLS certificates and the MAC is the subscription's only
 * credential, so it never travels over https (upstream.ts drops Cookie and
 * Authorization there anyway). Nothing here is logged but outcomes.
 */

import { fetchManifest, type FetchLimits } from '../fetch/manifest-fetch';
import { ObjectScanner } from './object-scanner';
import { fetchTextStream } from './stream-fetch';
import { lunaFailure, type LunaFailure } from '../luna-reply';
import { createLogger } from '../logger';
import { httpUrl } from '../upstream';
import {
  normalizeStalkerMac,
  normalizeStalkerPortalUrl,
  parseStalkerChannels,
  parseStalkerCreateLink,
  parseStalkerEnvelope,
  parseStalkerGenres,
  parseStalkerHandshake,
  parseStalkerShortEpg,
  stalkerApiCandidates,
  stalkerCmdNeedsLink,
  stalkerHeaders,
  stalkerRequestUrl,
  stripStalkerCmdPrefix,
  type StalkerAction,
  type StalkerChannel,
  type StalkerGenre,
} from '../shared/stalker-protocol';
import type { StalkerFailure } from '../shared/stalker';
import { cmdShape } from '../shared/stalker-shape';
import { linkBlanksAddress } from '../shared/stalker-link';

const log = createLogger('stalker');

// Most answers are small, but the manifest fetch's 1 MB cap is too small for them.
const MAX_BYTES = 8 * 1024 * 1024;
// The whole channel list is the one big answer: a portal can list tens of thousands.
const CATALOG_MAX_BYTES = 512 * 1024 * 1024;
const LOGIN_TIMEOUT_MS = 8000;
const DATA_TIMEOUT_MS = 20000;
const CATALOG_TIMEOUT_MS = 300000;
const LIMITS: FetchLimits = { hardMaxBytes: CATALOG_MAX_BYTES, maxTimeoutMs: CATALOG_TIMEOUT_MS };

// The list reaches the app in pages, so no one Luna answer is huge; the parsed
// list waits here for the app to read the rest.
export const CATALOG_PAGE_SIZE = 2000;
const CATALOG_CACHE_MS = 5 * 60 * 1000;

const MAX_CMD_LENGTH = 2048;
const MAX_CHANNEL_ID_LENGTH = 64;
const UNSAFE_TEXT = /[\0-\x1f\x7f]/;

export interface StalkerRequestInput {
  portalUrl?: unknown;
  mac?: unknown;
  op?: unknown;
  cmd?: unknown;
  channelId?: unknown;
  size?: unknown;
  offset?: unknown;
}

export type StalkerResult = { returnValue: true; [key: string]: unknown } | LunaFailure;

interface Session {
  api: string;
  token: string;
}

type Reply = { ok: true; js: unknown; bytes: number } | { ok: false; failure: LunaFailure; authFailed: boolean };
type Waiter = (session: Session | null, failure: LunaFailure | null) => void;
// `authFailed`: the token may be stale, so the caller may renew it once.
type Done = (result: StalkerResult, authFailed: boolean) => void;

const sessions: Record<string, Session> = {};
const pending: Record<string, Waiter[]> = {};

interface CachedCatalog {
  genres: StalkerGenre[];
  channels: StalkerChannel[];
  at: number;
}

const catalogs: Record<string, CachedCatalog> = {};

function fail(code: StalkerFailure, text: string): LunaFailure {
  return lunaFailure(code, text);
}

function failureCode(code: string): StalkerFailure {
  if (code === 'timeout') return 'timeout';
  if (code === 'too_large') return 'too_large';
  return 'network';
}

function call(
  api: string,
  mac: string,
  token: string | undefined,
  action: StalkerAction,
  timeoutMs: number,
  done: (reply: Reply) => void,
): void {
  fetchManifest(
    { url: stalkerRequestUrl(api, action), headers: stalkerHeaders(mac, token), maxBytes: (action as { action?: string }).action === 'get_all_channels' ? CATALOG_MAX_BYTES : MAX_BYTES, timeoutMs: timeoutMs },
    (res) => {
      if (!res.returnValue) {
        const authFailed = res.errorCode === 'http_401' || res.errorCode === 'http_403';
        done({ ok: false, authFailed: authFailed, failure: fail(authFailed ? 'auth' : failureCode(res.errorCode), res.errorText) });
        return;
      }
      const js = parseStalkerEnvelope(res.text);
      if (js === null) {
        // Portals often answer a stale token with a plain-text 200.
        done({ ok: false, authFailed: true, failure: fail('bad_response', 'The portal did not answer with data') });
        return;
      }
      done({ ok: true, js: js, bytes: res.text.length });
    },
    LIMITS,
  );
}

// handshake, then get_profile (it activates the token on most portals and
// answers an error on some, which is not fatal), against each candidate API.
function establish(key: string, portal: string, mac: string, done: Waiter): void {
  const candidates = stalkerApiCandidates(portal);
  let index = 0;
  let last: LunaFailure = fail('handshake_failed', 'No portal endpoint answered');
  const next = (): void => {
    if (index >= candidates.length) {
      done(null, last);
      return;
    }
    const api = candidates[index++];
    call(api, mac, undefined, { type: 'stb', action: 'handshake' }, LOGIN_TIMEOUT_MS, (reply) => {
      if (!reply.ok) {
        last = reply.failure;
        next();
        return;
      }
      const token = parseStalkerHandshake(reply.js);
      if (!token) {
        last = fail('handshake_failed', 'The portal gave no token');
        next();
        return;
      }
      call(api, mac, token, { type: 'stb', action: 'get_profile' }, LOGIN_TIMEOUT_MS, () => {
        const session: Session = { api: api, token: token };
        sessions[key] = session;
        done(session, null);
      });
    });
  };
  next();
}

// One handshake at a time per portal and MAC; concurrent callers share it.
function session(key: string, portal: string, mac: string, done: Waiter): void {
  const cached = sessions[key];
  if (cached) {
    done(cached, null);
    return;
  }
  if (pending[key]) {
    pending[key].push(done);
    return;
  }
  pending[key] = [done];
  establish(key, portal, mac, (s, failure) => {
    const waiters = pending[key];
    delete pending[key];
    waiters.forEach((waiter) => { waiter(s, failure); });
  });
}

type ChannelsReply =
  | { ok: true; channels: StalkerChannel[]; bytes: number }
  | { ok: false; failure: LunaFailure; authFailed: boolean };

const CHANNEL_BATCH = 500;

// The whole channel list, read as it arrives and cut into channels one at a time: a portal can
// list 50,000, and the answer then runs to tens of MB, more than the TV's service can hold as
// one text. Only the few fields kept per channel stay in memory.
function streamChannels(api: string, mac: string, token: string, done: (reply: ChannelsReply) => void): void {
  const channels: StalkerChannel[] = [];
  let batch: unknown[] = [];
  let bytes = 0;
  const flush = (): void => {
    if (!batch.length) return;
    const parsed = parseStalkerChannels(batch);
    for (let i = 0; i < parsed.length; i++) channels.push(parsed[i]);
    batch = [];
  };
  const scanner = new ObjectScanner((text) => {
    let object: unknown;
    try {
      object = JSON.parse(text);
    } catch {
      // One unreadable entry does not lose the rest of the list.
      return;
    }
    batch.push(object);
    if (batch.length >= CHANNEL_BATCH) flush();
  });
  fetchTextStream(
    {
      url: stalkerRequestUrl(api, { type: 'itv', action: 'get_all_channels' }),
      headers: stalkerHeaders(mac, token),
      timeoutMs: CATALOG_TIMEOUT_MS,
      maxBytes: CATALOG_MAX_BYTES,
    },
    (text) => {
      bytes += text.length;
      scanner.write(text);
    },
    (res) => {
      if (!res.returnValue) {
        const authFailed = res.errorCode === 'http_401' || res.errorCode === 'http_403';
        done({ ok: false, authFailed: authFailed, failure: fail(authFailed ? 'auth' : failureCode(res.errorCode), res.errorText) });
        return;
      }
      flush();
      // Plain text where the list should be is a refused token, as call() treats it.
      if (!scanner.jsonLike) {
        done({ ok: false, authFailed: true, failure: fail('bad_response', 'The portal did not answer with data') });
        return;
      }
      done({ ok: true, channels: channels, bytes: bytes });
    },
  );
}

function catalogPage(entry: CachedCatalog, offset: number): StalkerResult {
  const end = Math.min(entry.channels.length, offset + CATALOG_PAGE_SIZE);
  return {
    returnValue: true,
    genres: offset === 0 ? entry.genres : [],
    channels: entry.channels.slice(offset, end),
    total: entry.channels.length,
    nextOffset: end < entry.channels.length ? end : null,
  };
}

// The first page; a longer list is kept for the app's next requests.
function firstCatalogPage(key: string, entry: CachedCatalog): StalkerResult {
  const page = catalogPage(entry, 0);
  if (page.returnValue && page.nextOffset !== null) catalogs[key] = entry;
  else delete catalogs[key];
  return page;
}

// A later page, cut from the kept list; null when none is kept, it has expired, or the offset is past its end.
function laterCatalogPage(key: string, offset: number): StalkerResult | null {
  const entry = catalogs[key];
  if (!entry || Date.now() - entry.at > CATALOG_CACHE_MS || offset >= entry.channels.length) {
    delete catalogs[key];
    return null;
  }
  const page = catalogPage(entry, offset);
  if (page.returnValue && page.nextOffset === null) delete catalogs[key];
  return page;
}

function catalog(s: Session, mac: string, key: string, done: Done): void {
  call(s.api, mac, s.token, { type: 'itv', action: 'get_genres' }, DATA_TIMEOUT_MS, (g) => {
    if (!g.ok && g.authFailed) {
      done(g.failure, true);
      return;
    }
    // Genres only group the list; a portal that refuses them still has channels.
    const genres = g.ok ? parseStalkerGenres(g.js) : [];
    streamChannels(s.api, mac, s.token, (c) => {
      if (!c.ok) {
        done(c.failure, c.authFailed);
        return;
      }
      const channels = c.channels;
      // Sizes only, never the portal, MAC, or a channel.
      log.info('catalog loaded chars=' + String(c.bytes) + ' channels=' + String(channels.length));
      done(firstCatalogPage(key, { genres: genres, channels: channels, at: Date.now() }), false);
    });
  });
}

function link(s: Session, mac: string, cmd: string, done: Done): void {
  // A cmd that already is a plain URL is the fallback when create_link fails.
  const direct = stalkerCmdNeedsLink(cmd) ? '' : stripStalkerCmdPrefix(cmd);
  call(s.api, mac, s.token, { type: 'itv', action: 'create_link', cmd: cmd }, DATA_TIMEOUT_MS, (r) => {
    if (r.ok) {
      const linked = parseStalkerCreateLink(r.js);
      // A portal may answer an address, where it expected a template, with a link that blanks
      // what the address had filled in: that names no stream, so the address is the better link.
      const portalLink = linked && direct && linkBlanksAddress(direct, linked) ? '' : linked;
      const url = portalLink || direct;
      // Field names and shapes only, never the portal, MAC, token, or channel.
      log.info('create_link answered keys=' + (r.js && typeof r.js === 'object' ? Object.keys(r.js as object).join(',') : typeof r.js) +
        ' cmd=' + cmdShape(cmd) + ' link=' + cmdShape(linked || ''));
      if (url) done({ returnValue: true, url: url, via: portalLink ? 'portal' : 'cmd' }, false);
      else done(fail('no_link', 'The portal gave no stream link'), false);
      return;
    }
    if (r.authFailed) {
      done(r.failure, true);
      return;
    }
    if (direct) done({ returnValue: true, url: direct, via: 'cmd' }, false);
    else done(r.failure, false);
  });
}

function epg(s: Session, mac: string, channelId: string, size: number, done: Done): void {
  call(s.api, mac, s.token, { type: 'itv', action: 'get_short_epg', channelId: channelId, size: size }, DATA_TIMEOUT_MS, (r) => {
    if (!r.ok) {
      done(r.failure, r.authFailed);
      return;
    }
    done({ returnValue: true, programs: parseStalkerShortEpg(r.js) }, false);
  });
}

// Runs `op` on the portal's session, renewing the token once if it is refused.
function withSession(
  key: string,
  portal: string,
  mac: string,
  op: (s: Session, done: Done) => void,
  done: (result: StalkerResult) => void,
): void {
  const attempt = (retried: boolean): void => {
    session(key, portal, mac, (s, failure) => {
      if (!s) {
        done(failure || fail('handshake_failed', 'No portal endpoint answered'));
        return;
      }
      op(s, (result, authFailed) => {
        if (authFailed && !retried) {
          delete sessions[key];
          attempt(true);
          return;
        }
        done(result);
      });
    });
  };
  attempt(false);
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !UNSAFE_TEXT.test(value) ? value : '';
}

/** Validates one app request and answers it; `done` runs exactly once. */
export function stalkerRequest(input: StalkerRequestInput, done: (result: StalkerResult) => void): void {
  const mac = typeof input.mac === 'string' ? normalizeStalkerMac(input.mac) : null;
  if (!mac) {
    done(fail('bad_mac', 'The MAC address is not valid'));
    return;
  }
  const portal = typeof input.portalUrl === 'string' && input.portalUrl.trim() ? normalizeStalkerPortalUrl(input.portalUrl) : '';
  const parsed = httpUrl(portal);
  if (!parsed) {
    done(fail('bad_portal', 'The portal address is not valid'));
    return;
  }
  if (parsed.protocol === 'https:') {
    done(fail('https_unsupported', 'Only http portals are supported'));
    return;
  }
  const key = mac + ' ' + portal;

  if (input.op === 'catalog') {
    const offset = typeof input.offset === 'number' && isFinite(input.offset) && input.offset > 0
      ? Math.floor(input.offset)
      : 0;
    if (offset > 0) {
      // A later page comes from the list the first one kept, with no request to the portal.
      done(laterCatalogPage(key, offset) || fail('stale', 'The channel list expired; start again'));
      return;
    }
    withSession(key, portal, mac, (s, d) => { catalog(s, mac, key, d); }, done);
    return;
  }
  if (input.op === 'link') {
    const cmd = cleanText(input.cmd, MAX_CMD_LENGTH);
    if (!cmd) {
      done(fail('bad_request', 'A channel cmd is required'));
      return;
    }
    withSession(key, portal, mac, (s, d) => { link(s, mac, cmd, d); }, done);
    return;
  }
  if (input.op === 'epg') {
    const channelId = cleanText(input.channelId, MAX_CHANNEL_ID_LENGTH);
    if (!channelId) {
      done(fail('bad_request', 'A channel id is required'));
      return;
    }
    const size = typeof input.size === 'number' && isFinite(input.size) ? Math.max(1, Math.min(20, Math.floor(input.size))) : 10;
    withSession(key, portal, mac, (s, d) => { epg(s, mac, channelId, size, d); }, done);
    return;
  }
  done(fail('bad_request', 'Unknown operation'));
}
