import 'fake-indexeddb/auto';
import { forceCloseDatabase, IDBFactory } from 'fake-indexeddb';
import { describe, it, expect, vi } from 'vitest';
import { openPersistenceDb, USER_META_STORE } from './idb-database';
import { DB_NAME, DB_VERSION } from './idb-schema';

// A trivial read that fails with "The database connection is closing" if the
// caller is holding a stale, already-closed connection.
async function probe(db: IDBDatabase): Promise<void> {
  const tx = db.transaction(USER_META_STORE, 'readonly');
  tx.objectStore(USER_META_STORE).getAll();
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
  });
}

describe('openPersistenceDb reconnection', () => {
  it('reconnects after the connection is closed unexpectedly', async () => {
    const first = await openPersistenceDb();
    expect(first).not.toBeNull();
    await probe(first!);

    // Simulate webOS/the browser closing the connection out from under the
    // app (not something this code requested) — the exact failure mode that
    // left every read/write hitting "The database connection is closing"
    // until the app was relaunched.
    // fake-indexeddb types the parameter as the FDBDatabase class, but it takes an instance.
    forceCloseDatabase(first as unknown as Parameters<typeof forceCloseDatabase>[0]);

    const second = await openPersistenceDb();
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    // The new connection actually works — this is what a stale cached
    // connection would fail at.
    await expect(probe(second!)).resolves.toBeUndefined();
  });
});

describe('openPersistenceDb while another connection blocks the upgrade', () => {
  it.each(['succeeds', 'fails'])('leaves the database to the retry when the blocked open later %s', async (outcome) => {
    vi.resetModules();
    vi.stubGlobal('indexedDB', new IDBFactory());
    const { openPersistenceDb: open } = await import('./idb-database');
    const older = await new Promise<IDBDatabase>((resolve) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION - 1);
      request.onsuccess = () => resolve(request.result);
    });
    const blocked = indexedDB.open(DB_NAME, DB_VERSION);
    if (outcome === 'fails') blocked.addEventListener('upgradeneeded', () => blocked.transaction?.abort());
    const spy = vi.spyOn(indexedDB, 'open').mockReturnValueOnce(blocked);
    expect(await open()).toBeNull();

    const settled = new Promise(resolve => {
      blocked.addEventListener('success', resolve);
      blocked.addEventListener('error', resolve);
    });
    const retry = open();
    older.close();
    await settled;

    const db = await retry;
    await probe(db!);
    expect(await open()).toBe(db);
    if (outcome === 'succeeds') expect(() => blocked.result.transaction(USER_META_STORE)).toThrow();
    spy.mockRestore();
    vi.unstubAllGlobals();
  });
});
