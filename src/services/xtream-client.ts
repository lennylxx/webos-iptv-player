import { holdLiveStreams } from '../workers/held-values';
import { filterLiveStreams, liveCategoryCounts } from '../utils/xtream-category-filter';
import { markSharedDirectSources } from '../utils/xtream-live-match';
import type { XtreamLiveCategoryFilter } from '../types';
import { JsonArrayStream, JsonArrayStreamError } from '../parsers/json-array-stream';
import { FetchTextError, fetchLimitedText } from '../utils/fetch-helper';
import { xtreamPlayerApi, type XtreamCredentials } from '../utils/xtream-url';
import { createLogger } from '../utils/logger';
import { firstYoutubeVideoId } from '../utils/youtube';
import type { VodCategory, VodItem, VodInfo, SeriesCategory, SeriesItem, SeriesInfo, Episode, SidecarSubtitle } from '../types';
import { CONFIG } from '../config';
import { runAppWorkerTask } from '../workers/app-worker-client';
import type { XtreamCatalogStreamResponse } from './xtream-catalog-stream';
import { holdWorkerValue } from './worker-held-records';
import {
  categoryId, categoryIds, durationSeconds, outputFormats, panelFlag, panelRating, programmeText,
  timestampMs, timestampSeconds,
} from '../utils/xtream-normalize';

const log = createLogger('Xtream');

// Account check is an interactive "verify these credentials" call, so fail fast.
const ACCOUNT_INFO_TIMEOUT = 15000;
// Catalog calls can be large; use the default network timeout.
const CATALOG_TIMEOUT = 30000;

export type XtreamRequestErrorCode =
  | 'cancelled'
  | 'timeout'
  | 'too_large'
  | 'invalid_json'
  | 'request_failed';

export class XtreamRequestError extends Error {
  constructor(
    public readonly code: XtreamRequestErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'XtreamRequestError';
  }
}

export function isXtreamRequestCancelled(err: unknown): boolean {
  return err instanceof XtreamRequestError && err.code === 'cancelled';
}

/** Account status from the portal's `user_info`, normalized for display. */
export interface XtreamAccountInfo {
  /** False = the panel reached us but rejected the credentials (`auth: 0`). */
  auth: boolean;
  status: string;
  /** Unix seconds, or null for an unlimited/non-expiring account. */
  expiresAt: number | null;
  maxConnections: number;
  activeConnections: number;
  allowedOutputFormats: string[];
}

export interface XtreamLiveStream {
  isAdult?: boolean;
  streamId: string;
  name: string;
  icon: string;
  epgChannelId: string;
  categoryId: string;
  /** `category_id` plus any extra ids from a panel's `category_ids` array. */
  categoryIds: string[];
  directSource: string;
  directExactOnly?: boolean;
  archive: boolean;
  archiveDurationDays: number;
}

export interface XtreamLiveCatalogResult {
  held?: { token: string; total: number; kept: number; archived: number; counts: Record<string, number> };
  available: boolean;
  streams: XtreamLiveStream[];
}

export interface XtreamLiveCategory {
  isAdult?: boolean;
  id: string;
  name: string;
  parentId: string;
}

export interface XtreamServerClock {
  timeZone: string;
  offsetMinutes: number | null;
}

export interface XtreamArchiveListing {
  start: number;
  stop: number;
  hasArchive: boolean | null;
  title?: string;
  description?: string;
}

function parseListings(data: unknown, streamId: string): XtreamArchiveListing[] | null {
  const raw = record(data)?.epg_listings;
  if (!Array.isArray(raw)) return null;
  const listings: XtreamArchiveListing[] = [];
  for (const row of asArray(raw)) {
    const listedId = toStr(row.stream_id).trim();
    if (listedId && listedId !== streamId) continue;
    const start = timestampSeconds(row.start_timestamp);
    const stop = timestampSeconds(row.stop_timestamp);
    if (!start || stop <= start || stop > 8640000000000) continue;
    const item: XtreamArchiveListing = { start, stop, hasArchive: panelFlag(row.has_archive) };
    const title = programmeText(row.title);
    if (title) {
      item.title = title;
      item.description = programmeText(row.description);
    }
    listings.push(item);
  }
  return listings;
}

function toNumber(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function toStr(v: unknown): string {
  return v === null || v === undefined ? '' : String(v);
}

function catalogYear(value: unknown): number | null {
  if (value == null) return null;
  const match = /^(\d{4})(?:$|[-/.T ])/.exec(toStr(value).trim());
  const year = match ? Number(match[1]) : 0;
  return year > 0 ? year : null;
}

// Fill the final record directly instead of spreading temporary objects per title.
function addCatalogMetadata(item: VodItem | SeriesItem, source: Record<string, unknown>): void {
  if (panelFlag(source.is_adult)) item.isAdult = true;
  if (Array.isArray(source.category_ids)) {
    const ids = categoryIds(source);
    item.categoryId = ids[0] || '';
    if (ids.length > 1) item.categoryIds = ids;
  }
  const addedAt = timestampMs(source.added)
    ?? ('seriesId' in item ? timestampMs(source.last_modified) : null);
  if (addedAt !== null) item.addedAt = addedAt;
  const year = catalogYear(source.year) ?? catalogYear(source.releaseDate)
    ?? catalogYear(source.release_date) ?? catalogYear(source.releasedate);
  if (year !== null) item.year = year;
  if (source.genre != null) {
    const genre = toStr(source.genre).trim();
    if (genre) item.genre = genre;
  }
  if (source.backdrop_path != null) {
    const backdrop = firstBackdrop(source.backdrop_path);
    if (backdrop) item.backdrop = backdrop;
  }
}

function firstNonEmptyString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value !== 'number' && typeof value !== 'string') continue;
    const text = toStr(value);
    if (text.trim()) return text;
  }
  return '';
}

function mapFetchError(err: unknown): XtreamRequestError {
  if (err instanceof XtreamRequestError) return err;
  if (err instanceof FetchTextError) {
    if (err.code === 'aborted') {
      return new XtreamRequestError('cancelled', 'Xtream request was cancelled');
    }
    if (err.code === 'timeout') {
      return new XtreamRequestError('timeout', 'Xtream request timed out');
    }
    if (err.code === 'too_large') {
      return new XtreamRequestError('too_large', 'Xtream response exceeded its size limit');
    }
  }
  return new XtreamRequestError('request_failed', 'Xtream request failed');
}

function diagnosticEndpoint(url: string): string {
  try {
    return new URL(url).searchParams.get('action') || 'account_info';
  } catch {
    return 'unknown';
  }
}

function logRequestFailure(
  url: string,
  error: XtreamRequestError,
  timeout: number,
  maxBytes: number,
): void {
  if (error.code === 'cancelled') return;
  log.warn(
    'Xtream request failed',
    'event=xtream.request.failed',
    `endpoint=${diagnosticEndpoint(url)}`,
    `code=${error.code}`,
    `timeoutMs=${timeout}`,
    `limitBytes=${maxBytes}`,
  );
}

async function fetchJsonValue(
  url: string,
  timeout: number,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<unknown> {
  let text: string;
  try {
    text = await fetchLimitedText(url, maxBytes, timeout, signal);
  } catch (err) {
    throw mapFetchError(err);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new XtreamRequestError('invalid_json', 'Xtream response was not valid JSON');
  }
}

async function fetchJsonStrict(
  url: string,
  timeout: number,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    return await fetchJsonValue(url, timeout, maxBytes, signal);
  } catch (err) {
    if (err instanceof XtreamRequestError) logRequestFailure(url, err, timeout, maxBytes);
    throw err;
  }
}

export interface XtreamLiveStreamsRequest {
  forPlaylist?: { filter?: XtreamLiveCategoryFilter };
  url: string;
  timeout: number;
  maxBytes: number;
  /** Names the load for xtream.live-streams.cancel. */
  token?: string;
}

export interface XtreamLiveStreamsResponse extends XtreamLiveCatalogResult {
  failure?: XtreamRequestErrorCode;
}

const liveStreamsLoads = new Map<string, AbortController>();
let nextLiveStreamsToken = 1;

export function cancelLiveStreamsCatalog(token: string): void {
  liveStreamsLoads.get(token)?.abort();
}

// The worker and the page fallback share one bounded streaming parser.
export async function loadLiveStreamsCatalog(
  request: XtreamLiveStreamsRequest,
  signal?: AbortSignal,
): Promise<XtreamLiveStreamsResponse> {
  const { token } = request;
  const abort = token ? new AbortController() : null;
  if (token && abort) liveStreamsLoads.set(token, abort);
  try {
    const streams: XtreamLiveStream[] = [];
    const parser = new JsonArrayStream(row => {
      if (row && typeof row === 'object') appendLiveStream(streams, row as Record<string, unknown>);
    });
    const tail = await fetchLimitedText(request.url, request.maxBytes, {
      timeout: CONFIG.XTREAM.WHOLE_CATALOG_TIMEOUT_MS,
      headersTimeout: request.timeout,
      idleTimeout: request.timeout,
    }, abort?.signal ?? signal, undefined, undefined, chunk => parser.write(chunk));
    parser.write(tail);
    parser.finish();
    if (request.forPlaylist && streams.length && !abort?.signal.aborted) {
      markSharedDirectSources(streams);
      const filter = request.forPlaylist.filter;
      const selected = filter ? filterLiveStreams(filter, streams) : streams;
      let archived = 0;
      for (const stream of streams) if (stream.archive) archived++;
      return {
        available: true, streams: [],
        held: {
          token: holdLiveStreams(selected), total: streams.length, kept: selected.length,
          archived, counts: liveCategoryCounts(streams),
        },
      };
    }
    return { available: true, streams };
  } catch (err) {
    return {
      available: false,
      streams: [],
      failure: err instanceof JsonArrayStreamError ? 'invalid_json' : mapFetchError(err).code,
    };
  } finally {
    if (token) liveStreamsLoads.delete(token);
  }
}

export type XtreamClockFailure = XtreamRequestErrorCode | 'no_server_info';

export interface XtreamServerClockResult {
  clock: XtreamServerClock | null;
  failure?: XtreamClockFailure;
}

/** Worker side of `getServerClock`: never throws or logs, so the page logs why. */
export async function loadServerClockResult(
  creds: XtreamCredentials,
  signal?: AbortSignal,
): Promise<XtreamServerClockResult> {
  let data: unknown;
  try {
    data = await fetchJsonValue(
      xtreamPlayerApi(creds),
      ACCOUNT_INFO_TIMEOUT,
      CONFIG.XTREAM.ACCOUNT_MAX_BYTES,
      signal,
    );
  } catch (err) {
    return {
      clock: null,
      failure: err instanceof XtreamRequestError ? err.code : 'request_failed',
    };
  }
  const clock = serverClockFrom(data);
  return clock ? { clock } : { clock: null, failure: 'no_server_info' };
}

async function loadServerClock(
  creds: XtreamCredentials,
  signal?: AbortSignal,
): Promise<XtreamServerClock | null> {
  return serverClockFrom(await fetchJson(
    xtreamPlayerApi(creds),
    ACCOUNT_INFO_TIMEOUT,
    CONFIG.XTREAM.ACCOUNT_MAX_BYTES,
    signal,
  ));
}

function serverClockFrom(data: unknown): XtreamServerClock | null {
  if (!data || typeof data !== 'object') return null;
  const server = (data as { server_info?: unknown }).server_info;
  if (!server || typeof server !== 'object') return null;
  const record = server as Record<string, unknown>;
  return {
    timeZone: toStr(record.timezone),
    offsetMinutes: parseServerOffset(record),
  };
}

// Tolerant metadata callers model unsupported endpoints as null/empty.
// Cancellation still propagates to the request owner.
async function fetchJson(
  url: string,
  timeout: number,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    return await fetchJsonStrict(url, timeout, maxBytes, signal);
  } catch (err) {
    if (isXtreamRequestCancelled(err)) throw err;
    return null;
  }
}

async function fetchCatalogArray(
  url: string,
  maxBytes: number,
  idField: 'category_id' | 'stream_id' | 'series_id',
  signal?: AbortSignal,
): Promise<Record<string, unknown>[]> {
  const data = await fetchJsonStrict(url, CATALOG_TIMEOUT, maxBytes, signal);
  const items = asArray(data);
  if (!Array.isArray(data) || (data.length && !items.some(item => toStr(item[idField]) !== ''))) {
    const error = new XtreamRequestError('request_failed', 'Xtream catalog response was not a valid list');
    logRequestFailure(url, error, CATALOG_TIMEOUT, maxBytes);
    throw error;
  }
  return items;
}

interface SharedCatalogStream {
  token: string;
  task: Promise<XtreamCatalogStreamResponse>;
  batches: unknown[][];
  waiters: number;
  settled: boolean;
  items?: unknown[];
}

// Callers asking for the same catalog at once share one download.
const sharedCatalogStreams = new Map<string, SharedCatalogStream>();
let nextCatalogStreamToken = 1;

export interface WholeCatalogOptions {
  keepUnknownCategories?: boolean;
}

export interface SyncCatalogOptions extends WholeCatalogOptions {
  /** The cached list's version, compared in the worker. */
  previous?: { key: string; timestamp: number };
}

/**
 * A whole catalog the worker kept instead of sending. `data` is an empty
 * stand-in that writes the worker's list when cached; it is null when the
 * list matched `previous`.
 */
export interface SyncedCatalog {
  data: never[] | null;
  count: number;
  unchanged: boolean;
}

// One request for a whole catalog, streamed and parsed off the UI thread.
// The worker stops once every caller has aborted.
async function streamCatalogInWorker<T>(
  kind: 'vod' | 'series',
  url: string,
  accountId: string,
  categoryIds: string[],
  signal?: AbortSignal,
  options: WholeCatalogOptions = {},
): Promise<T[]> {
  const { response, stream } = await joinCatalogStream(kind, url, accountId, categoryIds, signal, options, false);
  if (!stream.items) {
    const items: unknown[] = [];
    for (const batch of stream.batches) {
      for (let i = 0; i < batch.length; i++) items.push(batch[i]);
    }
    stream.batches.length = 0;
    // Callers that shared the load share the list, so it is held once.
    if (response.held) holdWorkerValue(items, response.held, false);
    stream.items = items;
  }
  return stream.items as T[];
}

// The same load, but the list stays in the worker: the page gets only its
// size, so a 200k-item catalog never crosses to the UI thread.
async function syncCatalogInWorker(
  kind: 'vod' | 'series',
  url: string,
  accountId: string,
  categoryIds: string[],
  signal?: AbortSignal,
  options: SyncCatalogOptions = {},
): Promise<SyncedCatalog> {
  const { response, stream } = await joinCatalogStream(kind, url, accountId, categoryIds, signal, options, true);
  if (!stream.items) {
    const stand: never[] = [];
    if (response.held) holdWorkerValue(stand, response.held, true);
    stream.items = stand;
  }
  return {
    data: response.unchanged ? null : stream.items as never[],
    count: response.items,
    unchanged: !!response.unchanged,
  };
}

async function joinCatalogStream(
  kind: 'vod' | 'series',
  url: string,
  accountId: string,
  categoryIds: string[],
  signal: AbortSignal | undefined,
  options: SyncCatalogOptions,
  detached: boolean,
): Promise<{ response: XtreamCatalogStreamResponse; stream: SharedCatalogStream }> {
  const cancelled = (): XtreamRequestError =>
    new XtreamRequestError('cancelled', 'Xtream request was cancelled');
  if (signal?.aborted) throw cancelled();
  const timeout = CONFIG.XTREAM.WHOLE_CATALOG_TIMEOUT_MS;
  const maxBytes = CONFIG.XTREAM.WHOLE_CATALOG_MAX_BYTES;
  const keepUnknownCategories = !!options.keepUnknownCategories;
  const previous = options.previous;
  const key = JSON.stringify([kind, url, accountId, categoryIds, keepUnknownCategories, detached, previous ?? null]);
  let stream = sharedCatalogStreams.get(key);
  if (!stream) {
    const token = `catalog-${String(nextCatalogStreamToken++)}`;
    const batches: unknown[][] = [];
    const task = runAppWorkerTask('xtream.catalog-stream', {
      url, kind, accountId, categoryIds, keepUnknownCategories, token,
      headersTimeout: CONFIG.XTREAM.WHOLE_CATALOG_HEADERS_TIMEOUT_MS,
      idleTimeout: CATALOG_TIMEOUT, timeout, maxBytes,
      ...(detached ? { detached } : {}),
      ...(previous ? { previous } : {}),
    }, chunk => {
      batches.push(chunk.items);
    });
    const started: SharedCatalogStream = { token, task, batches, waiters: 0, settled: false };
    const settle = (): void => {
      started.settled = true;
      if (sharedCatalogStreams.get(key) === started) sharedCatalogStreams.delete(key);
    };
    task.then(settle, settle);
    sharedCatalogStreams.set(key, started);
    stream = started;
  }
  const joined = stream;
  joined.waiters++;
  let left = false;
  const leave = (): void => {
    if (left) return;
    left = true;
    joined.waiters--;
    if (joined.waiters > 0 || joined.settled) return;
    if (sharedCatalogStreams.get(key) === joined) sharedCatalogStreams.delete(key);
    runAppWorkerTask('xtream.catalog-stream.cancel', { token: joined.token }).catch(() => undefined);
    // A load that finished before the cancel landed holds a list nobody will cache.
    joined.task.then((late) => {
      if (late.held) runAppWorkerTask('cache.release-held', { token: late.held.token }).catch(() => undefined);
    }, () => undefined);
  };
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      leave();
      reject(cancelled());
    };
    signal?.addEventListener('abort', onAbort);
  });
  let response;
  try {
    response = await Promise.race([joined.task, aborted]);
  } catch (err) {
    if (err instanceof XtreamRequestError) throw err;
    throw new XtreamRequestError('request_failed', 'Catalog worker failed');
  } finally {
    signal?.removeEventListener('abort', onAbort);
    leave();
  }
  if (response.failure) {
    const error = new XtreamRequestError(response.failure, 'Xtream catalog stream failed');
    logRequestFailure(url, error, timeout, maxBytes);
    throw error;
  }
  return { response, stream: joined };
}

export function vodItemFrom(s: Record<string, unknown>, accountId: string): VodItem {
  const item: VodItem = {
    accountId,
    streamId: toStr(s.stream_id),
    name: toStr(s.name),
    poster: toStr(s.stream_icon),
    rating: panelRating(s),
    categoryId: categoryId(s.category_id),
    containerExtension: toStr(s.container_extension),
  };
  addCatalogMetadata(item, s);
  return item;
}

export function seriesItemFrom(s: Record<string, unknown>, accountId: string): SeriesItem {
  const item: SeriesItem = {
    accountId,
    seriesId: toStr(s.series_id),
    name: toStr(s.name),
    poster: toStr(s.cover),
    rating: panelRating(s),
    categoryId: categoryId(s.category_id),
  };
  addCatalogMetadata(item, s);
  return item;
}

function firstBackdrop(value: unknown): string {
  if (Array.isArray(value)) {
    for (const entry of value) if (typeof entry === 'string' && entry.trim()) return entry.trim();
  }
  return typeof value === 'string' ? value.trim() : '';
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function vodInfoFrom(data: unknown, vodId: string): VodInfo | null {
  const response = record(data);
  const info = record(response?.info);
  const movie = record(response?.movie_data);
  const matching = movie && (movie.stream_id == null || toStr(movie.stream_id) === vodId) ? movie : null;
  if (!info && (!matching || !Object.keys(matching).length)) return null;
  const i = info ?? {};
  const m = matching ?? {};
  const text = (...keys: string[]) => firstNonEmptyString(...keys.map(key => i[key]), ...keys.map(key => m[key]));
  const releaseDate = text('releasedate', 'release_date', 'releaseDate');
  const result: VodInfo = {
    plot: text('plot'),
    cast: text('cast'),
    director: text('director'),
    genre: text('genre'),
    releaseDate,
    durationSecs: durationSeconds(i) || durationSeconds(m),
    poster: text('movie_image', 'cover_big', 'stream_icon', 'cover'),
    backdrop: firstBackdrop(i.backdrop_path) || firstBackdrop(m.backdrop_path),
    subtitles: parseSubtitles(i.subtitles ?? m.subtitles),
    imdbId: text('imdb_id', 'imdb').replace(/^tt/i, ''),
    tmdbId: text('tmdb_id', 'tmdb'),
    year: catalogYear(i.year) ?? catalogYear(releaseDate) ?? catalogYear(m.year) ?? 0,
    trailer: firstYoutubeVideoId(i.youtube_trailer, i.trailer, i.trailer_url,
      m.youtube_trailer, m.trailer, m.trailer_url),
  };
  const rating = panelRating(i) || panelRating(m);
  if (rating) result.rating = rating;
  const ext = text('container_extension').trim();
  if (/^[a-z0-9]+$/i.test(ext)) result.containerExtension = ext;
  return result;
}

// Coerce an unknown JSON value to an array of plain objects (empty if not an array).
function asArray(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v)
    ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
    : [];
}

function catalogCategory(row: Record<string, unknown>): VodCategory {
  const category: VodCategory = { id: categoryId(row.category_id), name: toStr(row.category_name) };
  if (panelFlag(row.is_adult)) category.isAdult = true;
  return category;
}

function liveCatalogResult(url: string, result: XtreamLiveStreamsResponse): XtreamLiveCatalogResult {
  if (result.failure) {
    const error = new XtreamRequestError(result.failure, 'Xtream request failed');
    if (isXtreamRequestCancelled(error)) throw error;
    logRequestFailure(url, error, CATALOG_TIMEOUT, CONFIG.XTREAM.CATALOG_MAX_BYTES);
  }
  return { available: result.available, streams: result.streams, ...(result.held ? { held: result.held } : {}) };
}

async function liveCatalogOnPage(url: string, signal?: AbortSignal): Promise<XtreamLiveCatalogResult> {
  return liveCatalogResult(url, await loadLiveStreamsCatalog({
    url, timeout: CATALOG_TIMEOUT, maxBytes: CONFIG.XTREAM.CATALOG_MAX_BYTES,
  }, signal));
}

function appendLiveStream(streams: XtreamLiveStream[], stream: Record<string, unknown>): void {
  const streamId = toStr(stream.stream_id);
  if (!streamId) return;
  const primary = categoryId(stream.category_id);
  const item: XtreamLiveStream = {
    streamId,
    name: toStr(stream.name),
    icon: toStr(stream.stream_icon),
    epgChannelId: toStr(stream.epg_channel_id),
    categoryId: primary,
    categoryIds: Array.isArray(stream.category_ids) ? categoryIds(stream) : primary ? [primary] : [],
    directSource: toStr(stream.direct_source),
    archive: panelFlag(stream.tv_archive) === true,
    archiveDurationDays: Math.max(0, toNumber(stream.tv_archive_duration)),
  };
  if (panelFlag(stream.is_adult)) item.isAdult = true;
  streams.push(item);
}

// Sidecar subtitles from a VOD / episode info block. Only entries with an
// absolute http(s) URL are kept — panels vary, and a filename we can't resolve
// to a URL is useless (and unsafe to guess at).
function parseSubtitles(v: unknown): SidecarSubtitle[] {
  return asArray(v)
    .map((s) => ({
      id: toStr(s.subtitle_id ?? s.id),
      name: toStr(s.title ?? s.name),
      lang: toStr(s.language ?? s.lang),
      url: toStr(s.url ?? s.subtitle_url),
    }))
    .filter((s) => /^https?:\/\//i.test(s.url));
}

function parseServerOffset(server: Record<string, unknown>): number | null {
  const timestamp = timestampSeconds(server.timestamp_now);
  const timeNow = toStr(server.time_now);
  const match = timeNow.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!timestamp || !match) return null;
  const wallClockAsUtc = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6] || 0),
  );
  return Math.round((wallClockAsUtc - timestamp * 1000) / 60000);
}

/** A per-account handle over the Xtream `player_api.php` JSON endpoint. Flat
 *  composition (no inheritance); catalog methods grow on the same factory. */
export function createXtreamClient(creds: XtreamCredentials, accountId = '') {
  const getLiveStreamsOnPage = (signal?: AbortSignal) =>
    liveCatalogOnPage(xtreamPlayerApi(creds, 'get_live_streams'), signal);
  return {
    /** Account status, or null when the panel is unreachable / returns non-JSON. */
    async getAccountInfo(signal?: AbortSignal): Promise<XtreamAccountInfo | null> {
      const data = await fetchJson(
        xtreamPlayerApi(creds),
        ACCOUNT_INFO_TIMEOUT,
        CONFIG.XTREAM.ACCOUNT_MAX_BYTES,
        signal,
      ) as { user_info?: Record<string, unknown> } | null;
      const u = data?.user_info;
      if (!u) return null;
      return {
        auth: panelFlag(u.auth) === true,
        status: typeof u.status === 'string' ? u.status : '',
        expiresAt: timestampSeconds(u.exp_date) || null,
        maxConnections: toNumber(u.max_connections),
        activeConnections: toNumber(u.active_cons),
        allowedOutputFormats: outputFormats(u.allowed_output_formats),
      };
    },

    getLiveStreamsOnPage,

    async getLiveStreams(signal?: AbortSignal): Promise<XtreamLiveStream[]> {
      return (await getLiveStreamsOnPage(signal)).streams;
    },

    async getLiveStreamsResult(
      signal?: AbortSignal, forPlaylist?: XtreamLiveStreamsRequest['forPlaylist'],
    ): Promise<XtreamLiveCatalogResult> {
      const url = xtreamPlayerApi(creds, 'get_live_streams');
      const maxBytes = CONFIG.XTREAM.CATALOG_MAX_BYTES;
      // A 50k-stream catalog parses for seconds on a TV; keep it off the UI
      // thread. A cancel stops the worker's download and frees the caller.
      if (typeof Worker !== 'undefined') {
        const cancelled = (): XtreamRequestError =>
          new XtreamRequestError('cancelled', 'Xtream request was cancelled');
        if (signal?.aborted) throw cancelled();
        const token = signal ? `live-${String(nextLiveStreamsToken++)}` : undefined;
        const task = runAppWorkerTask('xtream.live-streams', {
          url,
          ...(forPlaylist ? { forPlaylist } : {}),
          timeout: CATALOG_TIMEOUT,
          maxBytes,
          ...(token ? { token } : {}),
        });
        let onAbort = (): void => undefined;
        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => {
            if (forPlaylist) void task.then(late => {
              return late.held && runAppWorkerTask('cache.release-held', { token: late.held.token });
            }).catch(() => undefined);
            if (token) runAppWorkerTask('xtream.live-streams.cancel', { token }).catch(() => undefined);
            reject(cancelled());
          };
          signal?.addEventListener('abort', onAbort);
        });
        let result: XtreamLiveStreamsResponse | null = null;
        try {
          result = await (signal ? Promise.race([task, aborted]) : task);
        } catch (err) {
          if (isXtreamRequestCancelled(err)) throw err;
          // The worker itself broke, not the request: retry on this thread.
          log.warn('Xtream live catalog worker failed', 'event=xtream.live_catalog.worker_failed', err);
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }
        if (result) return liveCatalogResult(url, result);
      }
      return liveCatalogOnPage(url, signal);
    },

    async getLiveCategories(signal?: AbortSignal): Promise<XtreamLiveCategory[]> {
      const arr = asArray(await fetchJson(
        xtreamPlayerApi(creds, 'get_live_categories'),
        CATALOG_TIMEOUT,
        CONFIG.XTREAM.CATEGORY_MAX_BYTES,
        signal,
      ));
      return arr
        .map((category) => ({
          ...(panelFlag(category.is_adult) ? { isAdult: true } : {}),
          id: categoryId(category.category_id),
          name: toStr(category.category_name),
          parentId: categoryId(category.parent_id),
        }))
        .filter(category => category.id !== '');
    },

    getServerClock(signal?: AbortSignal): Promise<XtreamServerClock | null> {
      return loadServerClock(creds, signal);
    },

    async getShortEpg(streamId: string, signal?: AbortSignal): Promise<XtreamArchiveListing[] | null> {
      return parseListings(await fetchJson(
        xtreamPlayerApi(creds, 'get_short_epg', { stream_id: streamId, limit: CONFIG.XTREAM.SHORT_EPG_LIMIT }),
        CATALOG_TIMEOUT,
        CONFIG.XTREAM.DETAIL_MAX_BYTES,
        signal,
      ), streamId);
    },

    async getArchiveListings(
      streamId: string,
      signal?: AbortSignal,
    ): Promise<XtreamArchiveListing[] | null> {
      const request = (action: string): Promise<unknown> => fetchJson(
        xtreamPlayerApi(creds, action, { stream_id: streamId }),
        CATALOG_TIMEOUT,
        CONFIG.XTREAM.DETAIL_MAX_BYTES,
        signal,
      );
      const listings = parseListings(await request('get_simple_data_table'), streamId);
      // Some legacy panels shipped `date` instead of Xtream's `data` action spelling.
      return listings ?? parseListings(await request('get_simple_date_table'), streamId);
    },

    async getVodCategories(signal?: AbortSignal): Promise<VodCategory[]> {
      const arr = await fetchCatalogArray(
        xtreamPlayerApi(creds, 'get_vod_categories'),
        CONFIG.XTREAM.CATEGORY_MAX_BYTES,
        'category_id',
        signal,
      );
      return arr
        .map(catalogCategory)
        .filter((c) => c.id !== '');
    },

    async getVodStreams(categoryId?: string, signal?: AbortSignal): Promise<VodItem[]> {
      const params = categoryId ? { category_id: categoryId } : undefined;
      const arr = await fetchCatalogArray(
        xtreamPlayerApi(creds, 'get_vod_streams', params),
        CONFIG.XTREAM.CATALOG_MAX_BYTES,
        'stream_id',
        signal,
      );
      return arr
        .map(s => vodItemFrom(s, accountId))
        .filter((v) => v.streamId !== '');
    },

    /** The whole movie catalog in one streamed request, parsed in the worker. */
    getAllVodStreams(
      categoryIds: string[],
      signal?: AbortSignal,
      options?: WholeCatalogOptions,
    ): Promise<VodItem[]> {
      return streamCatalogInWorker<VodItem>(
        'vod', xtreamPlayerApi(creds, 'get_vod_streams'), accountId, categoryIds, signal, options,
      );
    },

    /** getAllVodStreams for the cache only: the list stays in the worker. */
    syncAllVodStreams(
      categoryIds: string[],
      signal?: AbortSignal,
      options?: SyncCatalogOptions,
    ): Promise<SyncedCatalog> {
      return syncCatalogInWorker(
        'vod', xtreamPlayerApi(creds, 'get_vod_streams'), accountId, categoryIds, signal, options,
      );
    },

    async getVodInfo(vodId: string, signal?: AbortSignal): Promise<VodInfo | null> {
      const data = await fetchJsonStrict(
        xtreamPlayerApi(creds, 'get_vod_info', { vod_id: vodId }),
        CATALOG_TIMEOUT,
        CONFIG.XTREAM.DETAIL_MAX_BYTES,
        signal,
      );
      return vodInfoFrom(data, vodId);
    },

    async getSeriesCategories(signal?: AbortSignal): Promise<SeriesCategory[]> {
      const arr = await fetchCatalogArray(
        xtreamPlayerApi(creds, 'get_series_categories'),
        CONFIG.XTREAM.CATEGORY_MAX_BYTES,
        'category_id',
        signal,
      );
      return arr
        .map(catalogCategory)
        .filter((c) => c.id !== '');
    },

    async getSeries(categoryId?: string, signal?: AbortSignal): Promise<SeriesItem[]> {
      const params = categoryId ? { category_id: categoryId } : undefined;
      const arr = await fetchCatalogArray(
        xtreamPlayerApi(creds, 'get_series', params),
        CONFIG.XTREAM.CATALOG_MAX_BYTES,
        'series_id',
        signal,
      );
      return arr
        .map(s => seriesItemFrom(s, accountId))
        .filter((s) => s.seriesId !== '');
    },

    /** The whole series catalog in one streamed request, parsed in the worker. */
    getAllSeries(
      categoryIds: string[],
      signal?: AbortSignal,
      options?: WholeCatalogOptions,
    ): Promise<SeriesItem[]> {
      return streamCatalogInWorker<SeriesItem>(
        'series', xtreamPlayerApi(creds, 'get_series'), accountId, categoryIds, signal, options,
      );
    },

    /** getAllSeries for the cache only: the list stays in the worker. */
    syncAllSeries(
      categoryIds: string[],
      signal?: AbortSignal,
      options?: SyncCatalogOptions,
    ): Promise<SyncedCatalog> {
      return syncCatalogInWorker(
        'series', xtreamPlayerApi(creds, 'get_series'), accountId, categoryIds, signal, options,
      );
    },

    async getSeriesInfo(seriesId: string, signal?: AbortSignal): Promise<SeriesInfo | null> {
      const data = await fetchJsonStrict(
        xtreamPlayerApi(creds, 'get_series_info', { series_id: seriesId }),
        CATALOG_TIMEOUT,
        CONFIG.XTREAM.DETAIL_MAX_BYTES,
        signal,
      );
      if (!data || typeof data !== 'object') return null;
      const response = data as { info?: unknown; episodes?: unknown };
      const info = response.info && typeof response.info === 'object'
        ? response.info as Record<string, unknown>
        : {};
      const releaseDate = firstNonEmptyString(
        info.releaseDate,
        info.release_date,
        info.releasedate,
      );
      const yearValue = firstNonEmptyString(info.year, releaseDate);
      const yearMatch = yearValue.match(/\d{4}/);
      const runTime = info.episode_run_time;
      const episodesRaw = response.episodes;
      const episodesBySeason: Record<number, Episode[]> = {};
      if (episodesRaw && typeof episodesRaw === 'object') {
        const byKey = episodesRaw as Record<string, unknown>;
        for (const key in byKey) {
          const seasonNum = Number(key);
          episodesBySeason[seasonNum] = asArray(byKey[key])
            .map((e) => {
              const einfo = (e.info && typeof e.info === 'object') ? e.info as Record<string, unknown> : {};
              return {
                id: toStr(e.id),
                title: toStr(e.title),
                season: toNumber(e.season) || seasonNum,
                episode: toNumber(e.episode_num),
                containerExtension: toStr(e.container_extension),
                durationSecs: durationSeconds(einfo),
                plot: toStr(einfo.plot),
                poster: toStr(einfo.movie_image),
                subtitles: parseSubtitles(e.subtitles ?? einfo.subtitles),
              };
            })
            .filter((ep) => ep.id !== '');
        }
      }
      const seasons = Object.keys(episodesBySeason).map(Number).sort((a, b) => a - b);
      return {
        plot: toStr(info.plot),
        cast: toStr(info.cast),
        director: toStr(info.director),
        genre: toStr(info.genre),
        releaseDate,
        episodeRunTimeMins: Math.max(
          0,
          toNumber(Array.isArray(runTime) ? runTime[0] : runTime),
        ),
        poster: firstNonEmptyString(info.cover, info.movie_image, info.cover_big),
        backdrop: firstBackdrop(info.backdrop_path),
        rating: panelRating(info),
        imdbId: firstNonEmptyString(info.imdb_id, info.imdb).replace(/^tt/i, ''),
        tmdbId: firstNonEmptyString(info.tmdb_id, info.tmdb),
        year: yearMatch ? Number(yearMatch[0]) : 0,
        trailer: firstYoutubeVideoId(info.youtube_trailer, info.trailer, info.trailer_url),
        seasons,
        episodesBySeason,
      };
    },
  };
}

export type XtreamClient = ReturnType<typeof createXtreamClient>;
