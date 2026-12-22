import { afterEach, expect, it, vi } from 'vitest';
import { installWriteProbe, trackWrites } from './cache-writes.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function probe(phase: Parameters<typeof trackWrites>[0] = 'cold') {
  const writes = trackWrites(phase);
  vi.spyOn(console, 'debug').mockImplementation(writes.record);
  const install = (realm: 'page' | 'worker') => {
    class Store {
      name: string;
      transaction: ReturnType<typeof transaction>;
      constructor(name: string, tx: ReturnType<typeof transaction>) {
        this.name = name;
        this.transaction = tx;
      }
      put(_value: unknown) { return { transaction: this.transaction }; }
      delete(_key: string) { return { transaction: this.transaction }; }
    }
    class Cursor {
      source: { objectStore: Store };
      constructor(store: Store) { this.source = { objectStore: store }; }
      update(_value: unknown) { return { transaction: this.source.objectStore.transaction }; }
    }
    vi.stubGlobal('window', realm === 'page' ? {} : undefined);
    vi.stubGlobal('IDBObjectStore', Store);
    vi.stubGlobal('IDBCursor', Cursor);
    installWriteProbe();
    return { Store, Cursor };
  };
  const page = install('page');
  const worker = install('worker');
  return { writes, page, worker };
}

const transaction = () => Object.assign(new EventTarget(), { db: { name: 'iptv' } });

it('requires a committed guide write after the program title changes', () => {
  const { writes, worker, page } = probe('changed');
  const cleanup = transaction();
  new page.Store('cache-meta', cleanup).put({ byteSize: 90 });
  new page.Store('epg-cache', cleanup).delete('old');
  cleanup.dispatchEvent(new Event('complete'));
  const aborted = transaction();
  new worker.Store('epg-cache', aborted).put({ byteSize: 90 });
  aborted.dispatchEvent(new Event('abort'));
  expect(() => writes.report(1)).toThrow(/no committed EPG write/);

  const retry = transaction();
  new worker.Store('epg-cache', retry).put({ byteSize: 90 });
  retry.dispatchEvent(new Event('complete'));
  expect(writes.report(1)).toMatchObject({ bodyPuts: 1, abortedTx: 1 });
});

it('counts a multi-store worker commit once, charging the head and index but not metadata', () => {
  const { writes, worker, page } = probe();
  const tx = transaction();
  const body = new worker.Store('catalog-cache', tx);
  body.delete('old');
  body.put({ items: [] });
  body.put({ byteSize: 100 });
  new worker.Store('cache-meta', tx).put({ byteSize: 100 });
  new worker.Store('search-index-cache', tx).put({ byteSize: 20 });
  tx.dispatchEvent(new Event('complete'));
  const user = transaction();
  new page.Cursor(new page.Store('channel-state', user)).update({ byteSize: 10 });
  user.dispatchEvent(new Event('complete'));
  expect(writes.report(1)).toMatchObject({
    cacheTx: 1, userTx: 1, writeRequests: 5, userRequests: 1,
    bodyPuts: 2, indexPuts: 1, metadataPuts: 1, logicalWriteBytes: 120,
    transactions: [{ realm: 'worker' }, { realm: 'page' }],
  });
});

it('rejects missing workers and unfinished transactions and counts aborts separately', () => {
  const { writes, worker } = probe();
  expect(() => writes.report(2)).toThrow(/Incomplete/);
  const tx = transaction();
  new worker.Store('epg-cache', tx).put({ byteSize: 90 });
  expect(writes.quiet(0)).toBe(false);
  expect(() => writes.report(1)).toThrow(/Incomplete/);
  tx.dispatchEvent(new Event('abort'));
  expect(writes.report(1)).toMatchObject({
    cacheTx: 0, writeRequests: 0, logicalWriteBytes: 0, abortedTx: 1, abortedRequests: 1,
  });
});
