// Read after the heap measurements so the accounting query doesn't affect them.
export async function readGrowthStorage() {
  const estimate = await navigator.storage.estimate();
  const cache = await new Promise<Record<string, number>>((resolve, reject) => {
    const open = indexedDB.open('iptv');
    open.onupgradeneeded = () => open.transaction!.abort();
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('cache-meta', 'readonly');
      db.close();
      const store = tx.objectStore('cache-meta');
      const categories = ['playlist', 'catalog', 'epg', 'search', 'total'];
      const requests = categories.map(key => store.get(key));
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => {
        const bytes: Record<string, number> = {};
        categories.forEach((key, i) => { bytes[key] = requests[i].result?.bytes ?? 0; });
        if (!bytes.total) reject(new Error('No cache accounting for growth sample'));
        else resolve(bytes);
      };
    };
  });
  return { originBytes: estimate.usage, cache };
}
