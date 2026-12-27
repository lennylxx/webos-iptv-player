import '../polyfills';
import { cancelM3ULoad, fetchAndParseM3UInWorker } from '../parsers/m3u-loader';
import { cancelXMLTVLoad, fetchAndParseXMLTVInWorker } from '../parsers/xmltv-loader';
import { cancelLiveStreamsCatalog, loadLiveStreamsCatalog } from '../services/xtream-client';
import { cancelXtreamCatalogStream, streamXtreamCatalogInWorker } from '../services/xtream-catalog-stream';
import { adoptHeldValue, matchHeldEpg, measureHeldValue, releaseHeldValue, livePage, writeHeldValue } from './held-values';
import { exposeWorkerTasks, type WorkerTaskHandlers } from './worker-rpc';
import { SearchWorkerIndex } from './search-index';
import { IdbSearchCacheReader } from './search-cache-reader';
import { ScopedSearchIndex } from './scoped-search-index';
import type { AppWorkerTasks } from './tasks';
import { planTidy } from '../services/channel-tidy';

const cacheDb = new IdbSearchCacheReader(typeof indexedDB === 'undefined' ? undefined : indexedDB);
const searchIndex = new SearchWorkerIndex(cacheDb);
const scopedSearchIndex = new ScopedSearchIndex();
const handlers: WorkerTaskHandlers<AppWorkerTasks> = {
  'm3u.load': (request, emitChunk) => fetchAndParseM3UInWorker(request, emitChunk),
  'm3u.load.cancel': (request) => {
    cancelM3ULoad(request.token);
    return Promise.resolve();
  },
  'xmltv.load': (request, emitChunk) => fetchAndParseXMLTVInWorker(request, emitChunk),
  'xmltv.load.cancel': (request) => {
    cancelXMLTVLoad(request.token);
    return Promise.resolve();
  },
  'xtream.live-streams': request => loadLiveStreamsCatalog(request),
  'xtream.live-streams.page': request => Promise.resolve(livePage(request.token, request.options)),
  'xtream.live-streams.cancel': (request) => {
    cancelLiveStreamsCatalog(request.token);
    return Promise.resolve();
  },
  'xtream.catalog-stream': (request, emitChunk) =>
    streamXtreamCatalogInWorker(request, emitChunk, ref => searchIndex.catalogList({ store: 'catalog-cache', ...ref }, true)),
  'xtream.catalog-stream.cancel': (request) => {
    cancelXtreamCatalogStream(request.token);
    return Promise.resolve();
  },
  'cache.write-held': request => writeHeldValue(
    request,
    (writes, timeoutMs) => cacheDb.writeAll(writes, timeoutMs),
    (store, value) => searchIndex.retainCatalogRecord(store, value),
    index => searchIndex.retainStoredIndex(index),
  ),
  'cache.adopt-held': request => Promise.resolve(adoptHeldValue(
    request.token,
    value => searchIndex.adoptCatalogList(request.key, request.timestamp, value, request.state),
  )),
  'cache.match-epg': request => matchHeldEpg(request, (record, timeout) => cacheDb.read(record, timeout)),
  'cache.measure-held': request => Promise.resolve(measureHeldValue(request.token)),
  'cache.release-held': (request) => {
    releaseHeldValue(request.token);
    return Promise.resolve();
  },
  'search.index': request => searchIndex.index(request),
  'search.query': request => searchIndex.query(request),
  'search.release': request => searchIndex.release(request),
  'search.programmes': request => searchIndex.programmes(request),
  'search.vocabulary': request => searchIndex.vocabulary(request),
  'search.channels': request => searchIndex.channels(request),
  'search.guard': request => searchIndex.setGuard(request),
  'search.rules': request => searchIndex.rules(request),
  'search.catalog': request => searchIndex.catalog(request),
  'search.prewarm': request => searchIndex.prewarm(request),
  'search.persist': request => searchIndex.persist(request),
  'catalog.members': request => searchIndex.catalogMembers(request),
  'channel.tidy': request => planTidy(request.channels),
  'list-search.index': request => scopedSearchIndex.indexList(request),
  'list-search.query': request => scopedSearchIndex.queryList(request),
  'list-search.release': request => scopedSearchIndex.releaseList(request),
  'mapping-search.index': request => scopedSearchIndex.indexMapping(request),
  'mapping-search.query': request => scopedSearchIndex.queryMapping(request),
  'mapping-search.similar': request => scopedSearchIndex.similarMapping(request),
  'mapping-search.release': request => scopedSearchIndex.releaseMapping(request),
};

exposeWorkerTasks(
  self as unknown as Parameters<typeof exposeWorkerTasks<AppWorkerTasks>>[0],
  handlers,
);
