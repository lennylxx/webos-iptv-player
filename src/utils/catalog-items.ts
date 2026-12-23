interface Membership {
  categoryId: string;
  categoryIds?: string[];
  isAdult?: boolean;
}

export function catalogCategoryIds(item: { categoryId?: string; categoryIds?: string[] }): string[] {
  const primary = item.categoryId ?? '';
  const ids = item.categoryIds;
  if (!ids?.length) return [primary];
  return primary && !ids.includes(primary) ? [primary, ...ids] : ids;
}

export function catalogMemberships(
  rows: unknown[], idField: 'streamId' | 'seriesId', ids: string[],
) {
  const wanted = new Set(ids);
  const members: Array<[string, string[]]> = [];
  const adultCategories = new Set<string>();
  for (const row of rows) {
    const item = row as Membership & { streamId?: string; seriesId?: string };
    const id = String(item[idField]);
    const ruled = wanted.has(id);
    if (!ruled && !item.isAdult && !item.categoryIds?.length) continue;
    const categories = catalogCategoryIds(item);
    if (item.isAdult) for (const category of categories) adultCategories.add(category);
    if (ruled || categories.length > 1) members.push([id, categories]);
  }
  return { members, adultCategories: Array.from(adultCategories) };
}

export function matchesCatalogCategory(
  item: { categoryId?: string; categoryIds?: string[] }, wanted: Set<string>,
): boolean {
  return wanted.has(item.categoryId ?? '') || !!item.categoryIds?.some(id => wanted.has(id));
}

// Whether two catalog lists hold the same items, field for field, in order.
export function sameCatalogItems<T extends object>(left: T[], right: T[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const keys = Object.keys(left[i]) as Array<keyof T>;
    if (keys.length !== Object.keys(right[i]).length) return false;
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(right[i], key)) return false;
      const a = left[i][key];
      const b = right[i][key];
      if (a === b) continue;
      if (key !== 'categoryIds' || !Array.isArray(a) || !Array.isArray(b)
          || a.length !== b.length || a.some((id, j) => id !== b[j])) return false;
    }
  }
  return true;
}

// Preserve the winning title's metadata without losing other copies' locks.
export function mergeMembership<T extends Membership>(first: T, other: Membership): T {
  const ids = catalogCategoryIds(first);
  const extra = catalogCategoryIds(other).filter(id => id && !ids.includes(id));
  if (!extra.length && (!other.isAdult || first.isAdult)) return first;
  const result = { ...first };
  if (extra.length) result.categoryIds = ids.concat(extra);
  if (other.isAdult) result.isAdult = true;
  return result;
}
