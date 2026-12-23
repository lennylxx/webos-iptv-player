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
