import type { Send } from './cdp.ts';
import { visitPosters } from '../probes/footprint.ts';
import { posterBaseUrl } from '../fixtures/posters.ts';

type Paused = { requestId: string; request: { url: string } };

export async function posterWidth(send: Send, listen: (fn: (event: Paused) => void) => () => void,
  launch: () => Promise<void>) {
  let largest = 0;
  const requests: Promise<void>[] = [];
  let failure: unknown;
  const unsubscribe = listen(({ requestId, request }) => {
    const width = Number(/\/w(\d+)\//.exec(request.url)?.[1] ?? 1000);
    largest = Math.max(largest, width);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width * 1.5}"></svg>`;
    requests.push(send('Fetch.fulfillRequest', {
      requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/svg+xml' }],
      body: Buffer.from(svg).toString('base64'),
    }).then(() => {}, error => { failure = error; }));
  });
  try {
    await send('Fetch.enable', { patterns: [{ urlPattern: `${posterBaseUrl}*` }] });
    await launch();
    const result = await send('Runtime.evaluate', { expression: `(${visitPosters})()`, awaitPromise: true });
    await Promise.all(requests);
    if (failure) throw failure;
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'Poster check failed');
    if (!largest) throw new Error('No poster request');
    return largest;
  } finally {
    unsubscribe();
    await send('Fetch.disable');
  }
}
