import { prepareSearchDocuments } from '../../src/utils/channel-search.ts';
import { GuideProgrammes } from '../../src/workers/programme-search-index.ts';
import { buildSourceIndex } from '../../src/workers/search-source-index.ts';

// Count backing stores reachable from the list, not GC timing or duplicate views.
function retainedBytes(root: object): number {
  const seen = new Set<object>();
  function visit(value: unknown): number {
    if (!value || typeof value !== 'object' || seen.has(value)) return 0;
    seen.add(value);
    if (ArrayBuffer.isView(value)) return visit(value.buffer);
    if (value instanceof ArrayBuffer) return value.byteLength;
    let bytes = 0;
    for (const key of Object.keys(value)) bytes += visit(Reflect.get(value, key));
    return bytes;
  }
  return visit(root);
}

export function measureGuideSearch(scope: Pick<typeof window, 'Int8Array' | 'Int32Array'> = window) {
  const ids = Array.from({ length: 500 }, (_, i) => 'e' + String(i));
  const rows = Array.from({ length: 200 }, (_, i) => ({
    title: 'Bravo ' + String(i), category: '', description: 'one two three four five six seven eight nine ten',
  }));
  const programmes: Record<string, typeof rows> = {};
  for (const id of ids) programmes[id] = rows;
  const record = { store: 'epg-cache' as const, key: 'http://host/a', timestamp: 1 };
  const index = buildSourceIndex(record, { url: record.key, timestamp: 1, data: { programmes } });
  const channels = ids.map(id => [id, '']);
  const list = GuideProgrammes.from([index], {
    records: [record], runIds: ids, runChannels: Uint32Array.from(ids, (_, i) => i),
    runRecords: new Uint32Array(ids.length), runCounts: new Uint32Array(ids.length).fill(rows.length),
    samples: { indices: [], documents: [] },
  }, channels, prepareSearchDocuments(channels, 'folded'));
  const visible = list.visible(new Uint8Array(ids.length).fill(1, 1));
  const options = { limit: 3, strict: false, multilingual: false, byScript: false, fuzzyFill: 200 };
  visible.rank('bravo', options);
  const before = retainedBytes(visible);
  const hits = visible.rank('bravx', options);
  const visibleTokenBytes = retainedBytes(visible) - before;
  if (index.length !== 100000 || visible.length !== 200 || hits.join() !== '0,1,2') {
    throw new Error('Incomplete filtered guide');
  }

  // The scoring arrays are temporary and gone by the next heap sample.
  let longQueryScoreBytes = 0;
  function counted<T extends Int8ArrayConstructor | Int32ArrayConstructor>(type: T): T {
    return new Proxy(type, {
      construct(target, args) {
        const array: Int8Array | Int32Array = Reflect.construct(target, args);
        longQueryScoreBytes += array.byteLength;
        return array;
      },
    });
  }
  const { Int8Array: narrow, Int32Array: wide } = scope;
  try {
    scope.Int8Array = counted(narrow);
    scope.Int32Array = counted(wide);
    if (visible.rank('bravx '.repeat(100), options).join() !== hits.join()) throw new Error('Long query mismatch');
  } finally {
    scope.Int8Array = narrow;
    scope.Int32Array = wide;
  }

  // Batch one-candidate Ask lookups above the browser timer resolution.
  const times: number[] = [];
  for (let round = 0; round < 6; round++) {
    const start = performance.now();
    for (let i = 0; i < 1000; i++) {
      if (list.matcher('missing', 1)(i)) throw new Error('Unexpected Ask match');
    }
    if (round) times.push(performance.now() - start);
  }
  return { visibleTokenBytes, longQueryScoreBytes, ask1000Ms: times.sort((a, b) => a - b)[2] };
}
