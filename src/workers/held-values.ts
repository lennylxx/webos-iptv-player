import { LivePages, type LivePage, type LivePageOptions } from '../services/xtream-live-pages';
import type { XtreamLiveStream } from '../services/xtream-client';
import { CONFIG } from '../config';
import { sameCachedValue } from '../services/cache-equality';
import { isPackedEpgRecord, type PackedEpgFilter } from '../services/epg-cache-codec';
import { withHeldValue, type HeldWriteRequest, type HeldWriteResult } from '../services/held-records';
import { serializedBytes } from '../utils/serialized-bytes';
import { chunkedPlaylistWrites, playlistChannelsBytes } from '../services/playlist-chunks';
import { catalogChunkMeta } from '../services/catalog-chunks';
import { CACHE_META_STORE, CATALOG_STORE, EPG_STORE, PLAYLIST_STORE, SEARCH_INDEX_STORE } from '../services/idb-schema';
import { SearchCacheError, type CacheWrite, type SearchCacheReader } from './search-cache-reader';
import { buildSourceIndex, sourceIndexCandidate, sourceIndexRecord, type SourceIndex } from './search-source-index';
import { createLogger } from '../utils/logger';

const log = createLogger('HeldValues');

export interface HeldValueWriteRequest extends HeldWriteRequest {
  token: string;
  timeoutMs: number;
}

interface HeldValue {
  live?: LivePages;
  playlistBlocks?: unknown[];
  read(): unknown;
  measure(): number;
  timer: ReturnType<typeof setTimeout>;
  pool: HoldPool;
}

type HoldPool = 'lists' | 'epg' | 'live';

// lists: vod and series lists for the active account, one being replaced,
// and the loaded playlist's channels. EPG sources get their own pool, so a
// guide never evicts a catalog list the page has no copy of. Every source
// parses at once while writes queue, so a guide is never evicted either:
// each load releases its own, and the expiry covers the rest.
const HOLD_LIMITS: Record<HoldPool, number> = { lists: 4, live: 2, epg: Number.POSITIVE_INFINITY };

const values = new Map<string, HeldValue>();
let counter = 0;
// Distinct per worker, so a token from a replaced worker never matches.
const workerId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

function hold(read: () => unknown, pool: HoldPool = 'lists', measure = () => serializedBytes(read())): string {
  const token = `${workerId}-${String(++counter)}`;
  const pooled: string[] = [];
  values.forEach((held, key) => { if (held.pool === pool) pooled.push(key); });
  while (pooled.length >= HOLD_LIMITS[pool]) releaseHeldValue(pooled.shift()!);
  values.set(token, {
    read,
    measure,
    pool,
    timer: setTimeout(() => releaseHeldValue(token), CONFIG.XTREAM.HELD_LIST_MS),
  });
  return token;
}

export function holdLiveStreams(streams: XtreamLiveStream[]): string {
  return hold(() => streams, 'live');
}

export function heldLiveStreams(token: string): XtreamLiveStream[] | null {
  const held = values.get(token);
  return held?.pool === 'live' && !held.live ? held.read() as XtreamLiveStream[] : null;
}

export function livePage(token: string, options?: LivePageOptions): LivePage | null {
  const held = values.get(token);
  if (!held || held.pool !== 'live') return null;
  if (options && !held.live) held.live = new LivePages(held.read() as XtreamLiveStream[], options, true);
  if (!held.live) return null;
  const page = held.live.next();
  if (page.done) releaseHeldValue(token);
  return page;
}

export function takeLiveStreams(token: string): XtreamLiveStream[] | null {
  const streams = heldLiveStreams(token);
  if (streams) releaseHeldValue(token);
  return streams;
}

export function holdValue(value: unknown): string {
  return hold(() => value);
}

// Joined only once cached, so the task that kept them doesn't wait on it.
export function holdBatches(batches: unknown[][]): string {
  let pending: unknown[][] | null = batches;
  let joined: unknown[] = [];
  const read = () => {
    if (pending) {
      joined = joined.concat(...pending);
      pending = null;
    }
    return joined;
  };
  // The worker's batches are immutable after parsing. Reuse the measured
  // blocks when the page approves the write, including a quota retry.
  const blocks: unknown[] = [];
  let bytes: number | undefined;
  const token = hold(read, 'lists', () => bytes ??= playlistChannelsBytes(read(), blocks));
  values.get(token)!.playlistBlocks = blocks;
  return token;
}

// Built only once cached, so the task that kept the parts doesn't wait on it.
export function holdEpg(build: () => unknown): string {
  let built: { value: unknown } | null = null;
  return hold(() => {
    if (!built) built = { value: build() };
    return built.value;
  }, 'epg');
}

export function measureHeldValue(token: string): number | null {
  return values.get(token)?.measure() ?? null;
}

export interface HeldEpgMatchRequest {
  token: string;
  url: string;
  filter?: PackedEpgFilter | null;
}

export async function matchHeldEpg(
  { token, url, filter }: HeldEpgMatchRequest,
  read: SearchCacheReader['read'],
): Promise<Record<string, unknown> | null | undefined> {
  const held = values.get(token);
  if (held?.pool !== 'epg') return undefined;
  const raw = await read({ store: EPG_STORE, key: url }, CONFIG.XTREAM.HELD_WRITE_TIMEOUT_MS);
  if (!raw || !isPackedEpgRecord(raw)) return null;
  const { data, filter: storedFilter, ...header } = raw;
  return sameCachedValue(storedFilter ?? null, filter ?? null) && sameCachedValue(data, held.read())
    ? header : null;
}

export function releaseHeldValue(token: string): void {
  const held = values.get(token);
  if (!held) return;
  clearTimeout(held.timer);
  values.delete(token);
}

/** Hands a held value over to `adopt`, which keeps it instead of the cache; the hold ends either way. */
export function adoptHeldValue(token: string, adopt: (value: unknown) => boolean): boolean {
  const held = values.get(token);
  if (!held) return false;
  const adopted = adopt(held.read());
  releaseHeldValue(token);
  return adopted;
}

function indexForWrite(
  store: string, record: Record<string, unknown>, plan: HeldWriteRequest['search'],
): SourceIndex | null {
  if (!plan || (store !== PLAYLIST_STORE && store !== EPG_STORE && store !== CATALOG_STORE)) return null;
  const key = store === EPG_STORE ? record.url : record.key;
  if (typeof key !== 'string' || typeof record.timestamp !== 'number') return null;
  try {
    return buildSourceIndex({ store, key, timestamp: record.timestamp }, record);
  } catch (error) {
    if (!(error instanceof SearchCacheError || error instanceof SyntaxError
      || error instanceof TypeError || error instanceof RangeError)) throw error;
    log.warn('Skipping an unavailable search index', store, error.name);
    return null;
  }
}

export async function writeHeldValue(
  request: HeldValueWriteRequest,
  writeAll: (writes: CacheWrite[], timeoutMs: number) => Promise<void>,
  onWritten?: (store: string, value: Record<string, unknown>) => void,
  onIndexed?: (index: SourceIndex) => void,
): Promise<HeldWriteResult> {
  const held = values.get(request.token);
  const [first, ...rest] = request.writes;
  if (!held || !first) return 'missing';
  const value = withHeldValue(first.value, request.field, held.read());
  if (first.store === CATALOG_STORE && rest[0]?.store === CACHE_META_STORE) {
    rest[0] = { store: CACHE_META_STORE, value: catalogChunkMeta(rest[0].value, value) };
  }
  const writes: CacheWrite[] = request.chunkKeyPath
    ? chunkedPlaylistWrites(first.store, value, request.chunkKeyPath, held.playlistBlocks)
    : [{ store: first.store, value }];
  const batch = [...writes, ...rest];
  // Let the first explicit search build a paged guide index after startup.
  const plan = first.store === EPG_STORE && isPackedEpgRecord(value)
    && value.data.programmes[0]?.[0] === 'z' ? undefined : request.search;
  let index = indexForWrite(first.store, value, plan);
  try {
    if (plan && index) {
      const { bytes } = sourceIndexCandidate(index);
      if (bytes <= plan.maxBytes) {
        const { now, expiresAt } = plan;
        const indexed: CacheWrite = {
          store: SEARCH_INDEX_STORE, replaceIndexPrefix: index.prefix,
          value: {
            ...sourceIndexRecord(index), cacheCategory: 'search', byteSize: bytes,
            createdAt: now, updatedAt: now, lastAccessedAt: now, expiresAt,
          },
        };
        try {
          await writeAll([...batch, indexed], request.timeoutMs);
        } catch (error) {
          // The index is disposable. A failed combined write must not evict
          // other records to make room for it or lose the source.
          if (!(error instanceof SearchCacheError)
            || !['quota_exceeded', 'write_failed', 'transaction_failed', 'range_unavailable', 'store_missing']
              .includes(error.reason)) throw error;
          log.warn('Retrying the source without its search index', error.reason);
          index = null;
        }
      } else index = null;
    }
    if (!index) await writeAll(batch, request.timeoutMs);
  } catch (error) {
    if (error instanceof SearchCacheError && error.reason === 'range_unavailable') return 'missing';
    return error instanceof SearchCacheError && error.reason === 'quota_exceeded'
      ? 'quota_exceeded'
      : 'failed';
  }
  releaseHeldValue(request.token);
  onWritten?.(first.store, value);
  if (index) onIndexed?.(index);
  return 'written';
}
