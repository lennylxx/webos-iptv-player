// Bundle for Node. The fake origin never allocates the logical 100 MiB file.
import { FetchSession } from '../../src/utils/fetch-session';

const MIB = 1024 * 1024;
async function measure(streaming: boolean, status: number) {
  let readBytes = 0;
  const total = (streaming ? 100 : 16) * MIB;
  const original = globalThis.fetch;
  const body = streaming ? new ReadableStream<Uint8Array>({
    pull(controller) {
      const bytes = Math.min(65536, total - readBytes);
      if (!bytes) return controller.close();
      readBytes += bytes;
      controller.enqueue(new Uint8Array(bytes));
    },
  }, { highWaterMark: 0 }) : null;
  globalThis.fetch = async () => ({
    body, status,
    arrayBuffer: async () => {
      readBytes += total;
      return new ArrayBuffer(total);
    },
  }) as Response;
  const session = new FetchSession('http://host/file', { timeout: 5000 });
  try {
    await session.open();
    const prefix = await session.readPrefix(2 * MIB);
    process.stdout.write(JSON.stringify({ streaming, status, total, readBytes, retained: prefix.buffer.byteLength }) + '\n');
  } finally {
    session.close();
    globalThis.fetch = original;
  }
}
async function run() {
  for (const streaming of [true, false]) for (const status of [200, 206]) await measure(streaming, status);
}
void run();
