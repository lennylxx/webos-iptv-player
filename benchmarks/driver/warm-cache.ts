import type { Send } from './cdp.ts';

type Change = 'Storage.indexedDBContentUpdated' | 'Storage.indexedDBListUpdated';
type Listen = (event: Change, changed: () => void) => () => void;

// Keep the large IndexedDB snapshot in place. A write from either the page
// or a worker invalidates it, in which case the next launch seeds afresh.
export async function watchWarmCache(send: Send, listen: Listen) {
  const state = await send('Runtime.evaluate', {
    expression: '({ origin: location.origin, local: Object.entries(localStorage), session: Object.entries(sessionStorage) })',
    returnByValue: true,
  });
  if (state.exceptionDetails) throw new Error('Cannot read warm launch state');
  const { origin, local, session } = state.result.value;
  if (!origin || origin === 'null') return null;
  let dirty = false;
  const changed = () => { dirty = true; };
  const offContents = listen('Storage.indexedDBContentUpdated', changed);
  const offSchema = listen('Storage.indexedDBListUpdated', changed);
  const detach = () => { offContents(); offSchema(); };
  try {
    await send('Storage.trackIndexedDBForOrigin', { origin });
  } catch (error) {
    detach();
    if (!/not found|wasn't found|not supported|unknown method|method not available/i.test(String(error))) throw error;
    return null;
  }
  return {
    async restore() {
      if (dirty) return false;
      const restored = await send('Runtime.evaluate', {
        expression: `(${restoreStorage})(${JSON.stringify({ origin, local, session })})`, awaitPromise: true, returnByValue: true,
      });
      if (restored.exceptionDetails || typeof restored.result.value !== 'boolean') throw new Error('Cannot restore warm launch state');
      return restored.result.value && !dirty;
    },
    async close() {
      detach();
      await send('Storage.untrackIndexedDBForOrigin', { origin });
    },
  };
}

export async function restoreStorage(state: { origin: string; local: string[][]; session: string[][] }) {
  if (location.origin !== state.origin) throw new Error('Warm launch origin changed');
  // Drain writes from the previous document before trusting the observer.
  const compatible = await new Promise<boolean>((resolve, reject) => {
    const open = indexedDB.open('iptv');
    open.onupgradeneeded = () => open.transaction!.abort();
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        if (!db.objectStoreNames.contains('playlist-cache')) return resolve(false);
        const tx = db.transaction(Array.from(db.objectStoreNames), 'readonly');
        tx.objectStore('playlist-cache').count();
        tx.oncomplete = () => resolve(true);
        tx.onabort = () => reject(tx.error);
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
  if (!compatible) return false;
  const reset = (storage: Storage, values: string[][]) => {
    storage.clear();
    for (const [key, value] of values) storage.setItem(key, value);
  };
  reset(localStorage, state.local);
  reset(sessionStorage, state.session);
  return true;
}
