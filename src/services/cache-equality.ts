// Shared with the app worker, so it must stay free of DOM and storage access.
//
// Exact comparisons of a cached record's parts with the values a refresh
// would write in their place. Key order counts, so a match means the write
// would store the same value, not merely an equivalent one.

const hasOwn = Object.prototype.hasOwnProperty;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** Whether two structured-clone values are the same, key order included. */
export function sameCachedValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return Number.isNaN(a) && Number.isNaN(b);
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameCachedValue(a[i], b[i])) return false;
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  const other = Object.keys(b);
  if (keys.length !== other.length) return false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (other[i] !== key || !sameCachedValue(a[key], b[key])) return false;
  }
  return true;
}

// Set on a channel by the user's customization, never by a parser.
const CUSTOMIZATION_KEYS = ['sourceName', 'sourceGroup', 'groupKey'];

/**
 * Whether a cached channel holds what a refresh would write for `channel`.
 * The worker writes a channel as the parser delivered it, the page as the
 * user's customization left it; both read back the same, since a load
 * restores `name` and `group` from `sourceName` and `sourceGroup`. The
 * stored copy must match one form exactly.
 */
export function cachedChannelMatches(stored: unknown, channel: object): boolean {
  return sameCachedValue(stored, channel) || matchesSourceForm(stored, channel);
}

function matchesSourceForm(stored: unknown, channel: object): boolean {
  if (!isPlainObject(stored)) return false;
  const page = channel as Record<string, unknown>;
  const keys = Object.keys(stored);
  let index = 0;
  for (const key in page) {
    if (!hasOwn.call(page, key) || CUSTOMIZATION_KEYS.indexOf(key) >= 0) continue;
    if (keys[index++] !== key) return false;
    let value = page[key];
    if (key === 'name' && page.sourceName !== undefined) value = page.sourceName;
    else if (key === 'group' && page.sourceGroup !== undefined) value = page.sourceGroup;
    if (!sameCachedValue(stored[key], value)) return false;
  }
  return index === keys.length;
}
