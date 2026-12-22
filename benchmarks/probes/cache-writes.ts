import type { WritePhase } from '../suites/cache-writes.ts';
type Stores = Record<string, { requests: number; puts: number; bytes: number }>;
type Realm = 'page' | 'worker';
type Transaction = { realm: Realm; event: 'complete' | 'abort'; stores: Stores };
type ProbeMessage = Transaction | { realm: Realm; event: 'ready' } | { realm: Realm; event: 'start' };

// Runs before the app in both realms. Report on transaction completion:
// an idle worker may disappear before the page finishes its search.
export function installWriteProbe(report: (text: string) => void = text => console.debug(text)) {
  const realm = typeof window === 'undefined' ? 'worker' : 'page';
  const send = (event: ProbeMessage['event'], stores?: Stores) =>
    report('benchmark:idb:' + JSON.stringify({ realm, event, stores }));
  const transactions = new WeakMap<IDBTransaction, Stores>();
  const observe = <T extends IDBObjectStore | IDBCursor>(prototype: T, methods: (keyof T)[]) => {
    type Write = (this: IDBCursor | IDBObjectStore, ...args: unknown[]) => IDBRequest<unknown>;
    const writes = prototype as Record<keyof T, Write>;
    for (const method of methods) {
      const original = writes[method];
      writes[method] = function (...args) {
        const request = original.apply(this, args);
        const tx = request.transaction;
        if (tx?.db.name !== 'iptv') return request;
        let stores = transactions.get(tx);
        if (!stores) {
          stores = Object.create(null) as Stores;
          transactions.set(tx, stores);
          send('start');
          tx.addEventListener('complete', () => send('complete', stores));
          tx.addEventListener('abort', () => send('abort', stores));
        }
        const source = this instanceof IDBCursor ? this.source : this;
        const name = ('objectStore' in source ? source.objectStore : source).name;
        const counts = stores[name] ??= { requests: 0, puts: 0, bytes: 0 };
        counts.requests++;
        if (method === 'put' || method === 'add' || method === 'update') {
          counts.puts++;
          // For a chunked record only the head carries the full charge.
          counts.bytes += (args[0] as { byteSize?: number } | null)?.byteSize ?? 0;
        }
        return request;
      };
    }
  };
  observe(IDBObjectStore.prototype, ['put', 'add', 'delete', 'clear']);
  observe(IDBCursor.prototype, ['update', 'delete']);
  send('ready');
}

export function trackWrites(phase: WritePhase) {
  const transactions: Transaction[] = [];
  const ready = { page: 0, worker: 0 };
  let pending = 0;
  let lastActivity = 0;
  return {
    record(text: string) {
      const prefix = 'benchmark:idb:';
      if (!text.startsWith(prefix)) return;
      const message: ProbeMessage = JSON.parse(text.slice(prefix.length));
      lastActivity = performance.now();
      if (message.event === 'ready') ready[message.realm]++;
      else if (message.event === 'start') pending++;
      else {
        pending--;
        transactions.push(message);
      }
    },
    quiet(ms: number) {
      return pending === 0 && performance.now() - lastActivity >= ms;
    },
    report(workers: number) {
      if (ready.page !== 1 || !workers || ready.worker !== workers || pending) {
        throw new Error(`Incomplete write probe: ${JSON.stringify({ ready, workers, pending })}`);
      }
      if (phase === 'changed' && !transactions.some(
        ({ event, stores }) => event === 'complete' && stores['epg-cache']?.puts > 0,
      )) {
        throw new Error('Incomplete changed-guide sample: no committed EPG write');
      }
      const totals = {
        cacheTx: 0, userTx: 0, writeRequests: 0, userRequests: 0,
        metadataPuts: 0, bodyPuts: 0, indexPuts: 0, logicalWriteBytes: 0,
        abortedTx: 0, abortedRequests: 0,
      };
      for (const { event, stores } of transactions) {
        if (event === 'abort') {
          totals.abortedTx++;
          for (const counts of Object.values(stores)) totals.abortedRequests += counts.requests;
          continue;
        }
        let cache = false;
        let user = false;
        for (const [name, counts] of Object.entries(stores)) {
          if (name !== 'cache-meta' && !name.endsWith('-cache')) {
            user = true;
            totals.userRequests += counts.requests;
            continue;
          }
          cache = true;
          totals.writeRequests += counts.requests;
          if (name === 'cache-meta') totals.metadataPuts += counts.puts;
          else {
            if (name === 'search-index-cache') totals.indexPuts += counts.puts;
            else totals.bodyPuts += counts.puts;
            totals.logicalWriteBytes += counts.bytes;
          }
        }
        if (cache && user) throw new Error('Mixed cache and user transaction');
        if (cache) totals.cacheTx++;
        if (user) totals.userTx++;
      }
      return { ...totals, transactions };
    },
  };
}
