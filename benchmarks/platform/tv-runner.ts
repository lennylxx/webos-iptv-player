import { connectCdpWithAresFallback } from '../../scripts/cdp-client.mjs';
import { configuredDevice } from './device.ts';
import type { TeardownClient } from '../driver/app-teardown.ts';
import type { Send } from '../driver/cdp.ts';
import type { WorkerEvents } from '../driver/worker-observer.ts';

type TvEvents = WorkerEvents & {
  'Fetch.requestPaused': { requestId: string; request: { url: string } };
};

export type TvClient = {
  call: Send;
  on<K extends keyof TvEvents>(method: K, listener: (event: TvEvents[K]) => void): () => void;
} & TeardownClient;

export async function withTv<T>(appId: string, work: (client: TvClient) => Promise<T>) {
  const port = Number(process.env.TV_CDP_PORT ?? '9998');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid TV_CDP_PORT');
  const { name, host } = configuredDevice();
  const options = {
    appId, device: name, host, port, processSource: process,
    target: appId, targetSelection: 'legacy-tv-app',
  };
  const connection = await connectCdpWithAresFallback(options);
  const close = () => connection.close();
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
  try {
    return await work(connection.client);
  } finally {
    process.off('SIGINT', close);
    process.off('SIGTERM', close);
    close();
  }
}
