import { type AfterLeaveGuide, type AfterLeaveGuideSettings } from '../suites/after-leave.ts';


// Makes the stored whole-catalog records older than the cache index says, so
// the Worker cannot take them as Search's catalog and Search loads the movie
// and series lists onto the page instead.
export async function staleSearchCatalogRecords(options: { accountId: string }): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const requestValue = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const tx = db.transaction('catalog-cache', 'readwrite');
    const store = tx.objectStore('catalog-cache');
    for (const suffix of ['vod_all', 'series_all']) {
      const key = `${options.accountId}|${suffix}`;
      type CatalogRecord = { timestamp: number; updatedAt?: number };
      const flat = await requestValue<CatalogRecord | undefined>(store.get(key));
      const records = flat ? [flat] : await requestValue<CatalogRecord[]>(
        store.getAll(IDBKeyRange.bound([key, -1], [key, Infinity])),
      );
      if (!records.length) throw new Error(`The fixture has no ${key} record`);
      // Age the header and every block together without invalidating the snapshot.
      const timestamp = records[0].timestamp - 60_000;
      for (const record of records) {
        record.timestamp = timestamp;
        if ('updatedAt' in record) record.updatedAt = timestamp;
        store.put(record);
      }
    }
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

// Replaces the guide with one for the first `channels` playlist channels,
// `programmes` half-hour programmes each, read with a source time offset, in
// the Timeline layout. Returns the settings restoreAfterLeaveGuideFixture
// puts back; the fixture install or cleanup after the phase replaces the
// guide, which is too large to hand back over a TV's debugger connection.
export async function installAfterLeaveGuideFixture(
  options: AfterLeaveGuide & { epgUrl: string; playlistKey: string },
): Promise<AfterLeaveGuideSettings> {
  const { playlistKey } = options;
  const api = window.__IPTV_BENCHMARK__;
  if (!api) throw new Error('Missing playlist fixture helpers');
  const halfHour = 30 * 60_000;
  const present = Math.floor(Date.now() / halfHour) * halfHour;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const requestValue = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const readTx = db.transaction(['playlist-cache', 'epg-cache'], 'readonly');
  const playlistStore = readTx.objectStore('playlist-cache');
  type GuideRecord = { data: { format: string; meta: unknown } };
  const [playlist, original] = await Promise.all([
    api.readPlaylist(playlistStore, playlistKey),
    requestValue<GuideRecord | undefined>(readTx.objectStore('epg-cache').get(options.epgUrl)),
  ]);
  if (!playlist || playlist.channels.length < options.channels || !original) {
    db.close();
    throw new Error('The after-leave guide needs the channel and guide fixtures');
  }
  const channels = playlist.channels.slice(0, options.channels);
  const packBlocks = <T extends unknown[]>(entries: T[], perBlock: number, weight: (entry: T) => number) => {
    const blocks = [];
    let block: unknown[] = [];
    let count = 0;
    for (const entry of entries) {
      block.push(...entry);
      count += weight(entry);
      if (count >= perBlock) {
        blocks.push(JSON.stringify(block));
        block = [];
        count = 0;
      }
    }
    if (block.length) blocks.push(JSON.stringify(block));
    return blocks;
  };
  const guideChannels: [string, string, string, null][] = [];
  const guideProgrammes: [string, (string | number)[]][] = [];
  const from = present - Math.floor(options.programmes / 2) * halfHour;
  channels.forEach((channel, index) => {
    const id = channel.id || `al-${String(index)}`;
    guideChannels.push([id, channel.name, '', null]);
    const flat = [];
    for (let slot = 0; slot < options.programmes; slot++) {
      const start = from + slot * halfHour;
      flat.push(start, start + halfHour, `Show ${String(index)}-${String(slot)}`, `Episode ${String(slot)}`, '', '');
    }
    guideProgrammes.push([id, flat]);
  });
  const timestamp = Date.now();
  const tx = db.transaction('epg-cache', 'readwrite');
  tx.objectStore('epg-cache').put({
    ...original,
    timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    lastAccessedAt: timestamp,
    data: {
      format: original.data.format,
      meta: original.data.meta,
      channels: packBlocks(guideChannels, 500, () => 1),
      programmes: packBlocks(guideProgrammes, 500, entry => entry[1].length / 6),
    },
  });
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  const saved = {
    offsets: localStorage.getItem('iptv_epg_offsets'),
    layout: localStorage.getItem('iptv_guide_layout'),
  };
  localStorage.setItem('iptv_epg_offsets', JSON.stringify({ [options.epgUrl]: options.offsetMinutes }));
  localStorage.setItem('iptv_guide_layout', JSON.stringify('timeline'));
  return saved;
}

export function restoreAfterLeaveGuideFixture(saved: AfterLeaveGuideSettings): void {
  const restore = (key: string, value: string | null) => {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  };
  restore('iptv_epg_offsets', saved.offsets);
  restore('iptv_guide_layout', saved.layout);
}
