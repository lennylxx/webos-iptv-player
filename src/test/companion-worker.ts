import type { Channel, Programme, SeriesItem, VodItem } from '../types';
import { guideChannelKey } from '../services/epg-channel-match';
import { SearchWorkerIndex } from '../workers/search-index';
import type { CachedRecord, SearchCacheKey, SearchCacheReader } from '../workers/search-cache-reader';
import type { SearchCacheRecord, SearchGuideSource } from '../workers/tasks';

export const GUIDE_URL = 'http://host/epg';

// What the page's services hold, which the harness stores as cache records.
export interface HarnessLists {
  channels: Channel[];
  // Programmes by guide channel id, which is the channel's id.
  guide: Record<string, Programme[]>;
  movies: VodItem[];
  series: SeriesItem[];
  accountId: string;
}

type Task = (payload: unknown) => unknown;

/**
 * The app worker for page tests: a real SearchWorkerIndex over in-memory
 * cache records, which mirror the lists the mocked services hold.
 */
export class WorkerHarness {
  readonly records = new Map<string, CachedRecord>();
  readonly tasks: Array<{ task: string; payload: unknown }> = [];
  // Every answer the worker sent, as the page received it.
  readonly replies: Array<{ task: string; reply: unknown }> = [];
  // The minutes the guide source is shifted by.
  sourceOffset = 0;
  // Whether the guide is cached, so the worker can read it.
  guideCached = true;
  // Whether the channels are, or the page posts them.
  channelsCached = true;
  // Whether channels added to the list join the one shown in place, as a
  // playlist still loading grows it.
  growInPlace = false;
  generation = 0;
  running = false;
  private revision = 0;
  private shown: { signature: string; list: Channel[] } | null = null;
  retains = 0;
  reads = 0;
  private index: SearchWorkerIndex;
  private lists: (() => HarnessLists) | null = null;
  private stamp = 100;
  private signatures = { channels: '', guide: '', movies: '', series: '' };
  private refs: Record<'playlist' | 'epg' | 'movies' | 'series', SearchCacheRecord | null> = {
    playlist: null, epg: null, movies: null, series: null,
  };
  // Tasks a test answers itself, ahead of the worker.
  readonly overrides = new Map<string, Task>();

  constructor() {
    this.index = this.createIndex();
  }

  /** A fresh worker and records for the next test, mirroring `lists`. */
  reset(lists: () => HarnessLists): void {
    this.lists = lists;
    this.records.clear();
    this.shown = null;
    this.tasks.length = 0;
    this.replies.length = 0;
    this.sourceOffset = 0;
    this.guideCached = true;
    this.channelsCached = true;
    this.growInPlace = false;
    this.overrides.clear();
    this.signatures = { channels: '', guide: '', movies: '', series: '' };
    this.refs = { playlist: null, epg: null, movies: null, series: null };
    this.index = this.createIndex();
    this.running = false;
    this.retains = 0;
    this.reads = 0;
  }

  /** EpgService.guideRevision: bumped whenever the guide the mock serves changed. */
  get guideRevision(): number {
    this.sync();
    return this.revision;
  }

  /**
   * PlaylistService.channels: a new list whenever the channels changed, as
   * the service replaces its list, even where a test changed it in place.
   */
  channels(list: Channel[]): Channel[] {
    const signature = list.map(channel => `${channel.id}|${channel.name}|${channel.group}`).join('\n');
    const shown = this.shown;
    if (shown && shown.signature !== signature && this.growInPlace
      && signature.indexOf(shown.signature) === 0 && list.length > shown.list.length) {
      for (const channel of list.slice(shown.list.length)) shown.list.push(channel);
      shown.signature = signature;
    } else if (!shown || shown.signature !== signature) {
      this.shown = { signature, list: list.slice() };
    }
    return this.shown!.list;
  }

  /** The worker went idle and was stopped: the next task starts an empty one. */
  terminate(): void {
    this.index = this.createIndex();
    this.running = false;
  }

  retain(): () => void {
    this.retains++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.retains--;
    };
  }

  async run(task: string, payload: unknown): Promise<unknown> {
    if (!this.running) this.generation++;
    this.running = true;
    this.tasks.push({ task, payload });
    const override = this.overrides.get(task);
    if (override) return override(payload);
    const reply = await this.answer(task, payload);
    this.replies.push({ task, reply });
    return reply;
  }

  /** The worker's own answer, past any override, as a test's override forwards it. */
  async direct(task: string, payload: unknown): Promise<unknown> {
    const reply = await this.answer(task, payload);
    this.replies.push({ task, reply });
    return reply;
  }

  private answer(task: string, payload: unknown): unknown {
    const index = this.index as unknown as Record<string, (request: unknown) => unknown>;
    const method: Record<string, string> = {
      'search.index': 'index',
      'search.query': 'query',
      'search.release': 'release',
      'search.persist': 'persist',
      'search.programmes': 'programmes',
      'search.vocabulary': 'vocabulary',
      'search.channels': 'channels',
      'search.guard': 'setGuard',
      'search.rules': 'rules',
      'search.catalog': 'catalog',
      'cache.adopt-held': 'adoptHeld',
    };
    if (task === 'cache.adopt-held') {
      const request = payload as { key: string; timestamp: number; value: unknown; state?: { complete: boolean } };
      return this.index.adoptCatalogList(request.key, request.timestamp, request.value, request.state);
    }
    const name = method[task];
    if (!name) throw new Error(`Unexpected worker task: ${task}`);
    return index[name].call(this.index, payload);
  }

  /** The tasks of one kind sent so far. */
  sent(task: string): unknown[] {
    return this.tasks.filter(entry => entry.task === task).map(entry => entry.payload);
  }

  get workerIndex(): SearchWorkerIndex {
    return this.index;
  }

  // Writes the records of whatever list changed since the last sync.
  sync(): HarnessLists {
    const lists = this.lists!();
    const signature = (value: unknown): string => JSON.stringify(value);
    const channels = signature(lists.channels);
    if (channels !== this.signatures.channels) {
      this.signatures.channels = channels;
      const timestamp = ++this.stamp;
      this.records.set('playlist-cache|combined', { key: 'combined', timestamp, data: { channels: lists.channels } });
      this.refs.playlist = { store: 'playlist-cache', key: 'combined', timestamp };
    }
    const guide = signature(lists.guide);
    if (guide !== this.signatures.guide) {
      this.signatures.guide = guide;
      this.revision++;
      const timestamp = ++this.stamp;
      const guideChannels: Record<string, { name: string }> = {};
      for (const id of Object.keys(lists.guide)) guideChannels[id] = { name: `guide ${id}` };
      this.records.set(`epg-cache|${GUIDE_URL}`, {
        url: GUIDE_URL, timestamp, data: { channels: guideChannels, programmes: lists.guide },
      });
      this.refs.epg = { store: 'epg-cache', key: GUIDE_URL, timestamp };
    }
    for (const kind of ['movies', 'series'] as const) {
      const list = lists[kind];
      const listed = signature(list);
      if (listed === this.signatures[kind]) continue;
      this.signatures[kind] = listed;
      const timestamp = ++this.stamp;
      const key = `${lists.accountId}|${kind === 'movies' ? 'vod_all' : 'series_all'}`;
      this.records.set(`catalog-cache|${key}`, { key, timestamp, data: list.slice() });
      this.refs[kind] = { store: 'catalog-cache', key, timestamp };
    }
    return lists;
  }

  /** PlaylistService.getChannelCacheSource, for the channels the records hold. */
  channelSource(): { record: SearchCacheRecord; length: number; selection: Uint32Array } | null {
    const lists = this.sync();
    if (!this.channelsCached) return null;
    const selection = new Uint32Array(lists.channels.length);
    for (let i = 0; i < selection.length; i++) selection[i] = i;
    return { record: this.refs.playlist!, length: lists.channels.length, selection };
  }

  /** EpgService.searchGuideSources. */
  guideSources(): SearchGuideSource[] | null {
    this.sync();
    if (!this.guideCached) return null;
    return [{
      url: GUIDE_URL, kind: 'manual', playlistIds: [], record: this.refs.epg,
      ...(this.sourceOffset ? { offsetMinutes: this.sourceOffset } : {}),
    }];
  }

  /** EpgService.searchMatchSample: a channel's guide is the one under its id. */
  matchSample(channel: Channel): [string, number] {
    const programmes = this.sync().guide[channel.id];
    return programmes && programmes.length ? [guideChannelKey(GUIDE_URL, channel.id), programmes.length] : ['', 0];
  }

  /** syncAllVodStreams / syncAllSeries. */
  catalogRef(kind: 'movies' | 'series'): SearchCacheRecord | null {
    this.sync();
    return this.refs[kind];
  }

  private createIndex(): SearchWorkerIndex {
    const reader: SearchCacheReader = {
      read: async (ref: SearchCacheKey) => {
        this.reads++;
        return this.records.get(`${ref.store}|${ref.key}`) ?? null;
      },
      count: async (ref: SearchCacheKey) => (this.records.has(`${ref.store}|${ref.key}`) ? 1 : 0),
      write: async (store: string, value: CachedRecord) => {
        this.records.set(`${store}|${String(value.key)}`, value);
      },
    };
    return new SearchWorkerIndex(reader);
  }
}

export const harness = new WorkerHarness();
