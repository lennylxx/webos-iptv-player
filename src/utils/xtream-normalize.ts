// Panels mix plain text and Base64. Only accept canonical, readable UTF-8.
export function programmeText(value: unknown): string {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  // Ordinary four-letter titles can also be valid Base64 with printable output.
  if (text.length === 4 && !text.endsWith('=')) return text;
  if (text.length < 4 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return text;
  try {
    const binary = atob(text);
    if (btoa(binary) !== text) return text;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    for (let i = 0; i < decoded.length; i++) {
      const code = decoded.charCodeAt(i);
      if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || (code >= 127 && code <= 159)) return text;
    }
    return decoded.trim();
  } catch {
    return text;
  }
}

export function panelFlag(value: unknown): boolean | null {
  const flag = typeof value === 'string' ? value.trim().toLowerCase() : value;
  if (flag === 1 || flag === true || flag === '1' || flag === 'true') return true;
  if (flag === 0 || flag === false || flag === '0' || flag === 'false') return false;
  return null;
}

export function outputFormats(value: unknown): string[] {
  const values = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : [];
  const formats: string[] = [];
  for (const entry of values) {
    if (typeof entry !== 'string') continue;
    const format = entry.trim().toLowerCase();
    if (format && formats.indexOf(format) < 0) formats.push(format);
  }
  return formats;
}

export function timestampMs(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  let timestamp = NaN;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const number = Number(text);
    timestamp = number < 1e12 ? number * 1000 : number;
  } else if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    timestamp = Date.parse(text);
  }
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
}

export function timestampSeconds(value: unknown): number {
  return Math.floor((timestampMs(value) ?? 0) / 1000);
}

function numericText(value: unknown, max: number): string {
  if (typeof value !== 'number' && typeof value !== 'string') return '';
  const text = String(value).trim();
  return /^\d+(?:\.\d+)?$/.test(text) && Number(text) <= max ? text : '';
}

export function panelRating(source: Record<string, unknown>): string {
  const rating = numericText(source.rating, 10);
  if (rating) return rating;
  const stars = numericText(source.rating_5based, 5);
  return stars ? String(Number(stars) * 2) : '';
}

export function categoryId(value: unknown): string {
  // Existing parental rules and cache keys use the provider's exact ID.
  if (typeof value === 'string') return value.trim() ? value : '';
  return typeof value === 'number' ? String(value) : '';
}

export function categoryIds(source: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const primary = categoryId(source.category_id);
  if (primary) ids.push(primary);
  if (Array.isArray(source.category_ids)) {
    for (const value of source.category_ids) {
      const id = categoryId(value);
      if (id && ids.indexOf(id) < 0) ids.push(id);
    }
  }
  return ids;
}

export function durationSeconds(source: Record<string, unknown>): number {
  const seconds = Number(numericText(source.duration_secs, Number.MAX_SAFE_INTEGER));
  if (seconds > 0) return seconds;
  const match = typeof source.duration === 'string' && /^(\d+):([0-5]\d):([0-5]\d)$/.exec(source.duration.trim());
  if (!match) return 0;
  const duration = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return Number.isSafeInteger(duration) ? duration : 0;
}
