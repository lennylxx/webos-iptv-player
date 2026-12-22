type Distribution<T> = { p50: number; p95: number; min: number; max: number; samples: T[] };
type Aggregate<T> = [NonNullable<T>] extends [number]
  ? Distribution<T> | (null extends T ? null[] : never)
  : [NonNullable<T>] extends [object] ? { [K in keyof T]: Aggregate<T[K]> } : T[];

export function aggregateInteractiveRuns<T extends object>(runs: T[]): Aggregate<T> {
  const distribution = (values: unknown[]) => {
    const sorted = values.filter(value => typeof value === 'number').sort((a, b) => a - b);
    if (!sorted.length) return null;
    const pick = (fraction: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
    return {
      p50: pick(0.5),
      p95: pick(0.95),
      min: sorted[0],
      max: sorted[sorted.length - 1],
      samples: values,
    };
  };
  // Numbers become distributions; other leaves keep every run's value.
  const merge = (items: unknown[]): unknown => {
    const first = items.find(item => item !== undefined && item !== null);
    if (typeof first === 'number') return distribution(items);
    if (first && typeof first === 'object') {
      const objects = items as (Record<string, unknown> | null | undefined)[];
      const keys = new Set(objects.flatMap(item => item ? Object.keys(item) : []));
      return Object.fromEntries(Array.from(keys).map(key => [key, merge(objects.map(item => item?.[key]))]));
    }
    return items;
  };
  return merge(runs) as Aggregate<T>;
}
