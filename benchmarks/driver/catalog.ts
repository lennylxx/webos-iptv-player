import { setTimeout as delay } from 'node:timers/promises';
import type { Send } from './cdp.ts';

type Paused = { requestId: string; request: { url: string } };

// An empty unfiltered response forces the production category fallback.
export async function withCategoryFallback<T>(origin: string, send: Send,
  listen: (fn: (event: Paused) => void) => () => void, work: () => Promise<T>) {
  const pending: Promise<void>[] = [];
  let failure: unknown;
  const off = listen(({ requestId, request }) => {
    const params = new URL(request.url).searchParams;
    const reply = params.get('action') === 'get_vod_streams' && !params.has('category_id')
      ? send('Fetch.fulfillRequest', {
        requestId, responseCode: 200, body: Buffer.from('[]').toString('base64'),
        responseHeaders: [
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Access-Control-Allow-Origin', value: '*' },
        ],
      })
      : send('Fetch.continueRequest', { requestId });
    pending.push(reply.then(() => {}, error => { failure = error; }));
  });
  try {
    await send('Fetch.enable', { patterns: [{ urlPattern: `${origin}/player_api.php*` }] });
    const result = await work();
    await Promise.all(pending);
    if (failure) throw failure;
    return result;
  } finally {
    off();
    await send('Fetch.disable');
  }
}

export async function retainedCatalogBytes(send: Send, workers: () => number) {
  const start = Date.now();
  while (workers()) {
    if (Date.now() - start > 30_000) throw new Error('Catalog workers still active');
    await delay(100);
  }
  await send('HeapProfiler.collectGarbage');
  const { usedSize, backingStorageSize } = await send('Runtime.getHeapUsage');
  if (!Number.isFinite(usedSize)) throw new Error('Missing page heap size');
  return Number.isFinite(backingStorageSize) ? usedSize + backingStorageSize : null;
}
