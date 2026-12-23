import { JsonArrayStream, JsonArrayStreamError } from '../parsers/json-array-stream';
import { holdValue } from '../workers/held-values';
import { mergeMembership, sameCatalogItems } from '../utils/catalog-items';
import { categoryId } from '../utils/xtream-normalize';
import { catalogListBytes } from './catalog-chunks';
import { FetchSession } from '../utils/fetch-session';
import type { SeriesItem, VodItem } from '../types';
import {
  seriesItemFrom,
  vodItemFrom,
  type XtreamRequestErrorCode,
} from './xtream-client';

export interface XtreamCatalogStreamRequest {
  url: string;
  kind: 'vod' | 'series';
  accountId: string;
  /** The panel's category order; items outside it are dropped. */
  categoryIds: string[];
  /** Stale category ids miss newer categories, so keep their items last. */
  keepUnknownCategories?: boolean;
  /** Names the load for xtream.catalog-stream.cancel. */
  token?: string;
  /** Panels build the whole list before the headers, so this wait is longer. */
  headersTimeout: number;
  /** Abort when no bytes arrive for this long once the body starts. */
  idleTimeout: number;
  timeout: number;
  maxBytes: number;
  /** Keep the list here for the cache write instead of sending it to the page. */
  detached?: boolean;
  /** The cached list to compare with, so an unchanged catalog is not rewritten. */
  previous?: { key: string; timestamp: number };
}

export type XtreamCatalogStreamChunk =
  | { kind: 'vod'; items: VodItem[] }
  | { kind: 'series'; items: SeriesItem[] };

export interface XtreamCatalogStreamResponse {
  failure?: XtreamRequestErrorCode;
  items: number;
  inputBytes: number;
  elapsedMs: number;
  /** The merged list, kept here for the page's cache write. */
  held?: { token: string; bytes: number };
  /** The list matches `previous`; nothing is held or sent. */
  unchanged?: boolean;
}

const BATCH_SIZE = 4000;
const READ_BYTES = 64 * 1024;
const activeStreams = new Map<string, FetchSession>();

export function cancelXtreamCatalogStream(token: string): void {
  activeStreams.get(token)?.stop('cancelled');
}

function itemIdOf(item: VodItem | SeriesItem): string {
  return 'streamId' in item ? item.streamId : item.seriesId;
}

// A secondary match must not displace a primary copy and its parental lock.
function mergeCatalog(
  categories: Map<string, Array<VodItem | SeriesItem>>,
  secondary: Array<VodItem | SeriesItem>,
  unknown: Array<VodItem | SeriesItem>,
  count: number,
): Array<VodItem | SeriesItem> {
  const result = new Array<VodItem | SeriesItem>(count);
  const seen = new Map<string, number>();
  let end = 0;
  const append = (bucket: Array<VodItem | SeriesItem>): void => {
    for (const item of bucket) {
      const id = itemIdOf(item);
      const position = seen.get(id);
      if (position !== undefined) {
        result[position] = mergeMembership(result[position], item);
        continue;
      }
      seen.set(id, end);
      result[end++] = item;
    }
    bucket.length = 0;
  };
  categories.forEach(append);
  append(secondary);
  append(unknown);
  result.length = end;
  return result;
}

/** Worker side of the whole-catalog load: never throws, so the UI thread logs. */
export async function streamXtreamCatalogInWorker(
  request: XtreamCatalogStreamRequest,
  emitChunk: (chunk: XtreamCatalogStreamChunk) => void,
  previousList: (ref: { key: string; timestamp: number }) => Promise<unknown[] | null>
    = () => Promise.resolve(null),
): Promise<XtreamCatalogStreamResponse> {
  const started = Date.now();
  const session = new FetchSession(request.url, {
    timeout: request.timeout,
    headersTimeout: request.headersTimeout,
    idleTimeout: request.idleTimeout,
  });
  if (request.token) activeStreams.set(request.token, session);
  let inputBytes = 0;
  let elements = 0;
  let items = 0;
  // Partition as items arrive so no second, unordered list survives until the merge.
  const categories = new Map<string, Array<VodItem | SeriesItem>>();
  for (const id of request.categoryIds) categories.set(id, []);
  const secondary: Array<VodItem | SeriesItem> = [];
  const unknown: Array<VodItem | SeriesItem> = [];
  let kept = 0;
  const parser = new JsonArrayStream(value => {
    elements++;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const source = value as Record<string, unknown>;
    const item = request.kind === 'vod'
      ? vodItemFrom(source, request.accountId)
      : seriesItemFrom(source, request.accountId);
    if (itemIdOf(item) === '') return;
    items++;
    const bucket = categories.get(item.categoryId);
    if (bucket && categoryId(source.category_id)) bucket.push(item);
    else if (bucket || item.categoryIds?.some(id => categories.has(id))) secondary.push(item);
    else if (request.keepUnknownCategories && item.categoryId) unknown.push(item);
    else return;
    kept++;
  });
  const fail = (failure: XtreamRequestErrorCode): XtreamCatalogStreamResponse =>
    ({ failure, items, inputBytes, elapsedMs: Date.now() - started });
  try {
    const response = await session.open();
    // close() cancels the body of a response left unread.
    if (!response.ok) return fail('request_failed');
    const declared = Number(response.headers?.get('content-length') || 0);
    if (declared > request.maxBytes) return fail('too_large');
    const decoder = new TextDecoder('utf-8');
    if (!session.streaming) {
      const bytes = await session.readAll();
      inputBytes = bytes.length;
      if (inputBytes > request.maxBytes) return fail('too_large');
      parser.write(decoder.decode(bytes));
    } else {
      while (true) {
        const next = await session.read(READ_BYTES);
        if (next.done) break;
        if (!next.value?.length) continue;
        inputBytes += next.value.length;
        if (inputBytes > request.maxBytes) return fail('too_large');
        parser.write(decoder.decode(next.value, { stream: true }));
      }
      parser.write(decoder.decode());
    }
    parser.finish();
    // Mirrors the per-category check: a list with no usable ids is an error page.
    if (elements && !items) return fail('request_failed');
    const merged = mergeCatalog(categories, secondary, unknown, kept);
    if (request.previous) {
      const previous = await previousList(request.previous);
      if (session.stopReason) return fail(session.stopReason);
      if (previous && sameCatalogItems(previous as object[], merged)) {
        return { items: merged.length, inputBytes, elapsedMs: Date.now() - started, unchanged: true };
      }
    }
    if (!request.detached) {
      for (let i = 0; i < merged.length; i += BATCH_SIZE) {
        emitChunk({ kind: request.kind, items: merged.slice(i, i + BATCH_SIZE) } as XtreamCatalogStreamChunk);
      }
    }
    return {
      items: merged.length,
      inputBytes,
      elapsedMs: Date.now() - started,
      held: { token: holdValue(merged), bytes: catalogListBytes(merged, request.kind === 'vod') },
    };
  } catch (error) {
    if (session.stopReason) return fail(session.stopReason);
    // A cut connection may come back whole; a malformed list won't.
    if (error instanceof JsonArrayStreamError) return fail(error.truncated ? 'request_failed' : 'invalid_json');
    return fail('request_failed');
  } finally {
    if (request.token) activeStreams.delete(request.token);
    session.close();
  }
}
