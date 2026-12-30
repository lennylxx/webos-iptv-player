import { parseUrl } from '../compat';
import { findAudioLanguage, findSubtitleLanguage, ORIGINAL_AUDIO } from '../shared/subtitle-languages';

export function objectValue(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid setup request');
  }
  return value as Record<string, unknown>;
}

export function stringValue(
  value: unknown,
  field: string,
  maxLength: number,
  required = true,
): string {
  if (typeof value !== 'string') throw new Error(`Invalid ${field}`);
  const text = value.trim();
  if ((required && !text) || text.length > maxLength) {
    throw new Error(`Invalid ${field}`);
  }
  return text;
}

export function httpUrl(value: unknown, field: string): string {
  const text = stringValue(value, field, 4096);
  let parsed: ReturnType<typeof parseUrl>;
  try {
    parsed = parseUrl(text);
  } catch {
    throw new Error(`Invalid ${field}`);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error(`Invalid ${field}`);
  }
  return text;
}

export function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`Invalid ${field}`);
  return value;
}

export function audioLanguage(value: unknown): string {
  if (value === ORIGINAL_AUDIO) return value;
  if (value === '' || (typeof value === 'string' && findAudioLanguage(value)?.code === value)) return value;
  throw new Error('Invalid preferred audio language');
}

export function subtitleLanguage(value: unknown): string {
  if (value === '' || (typeof value === 'string' && findSubtitleLanguage(value)?.code === value)) return value;
  throw new Error('Invalid preferred subtitle language');
}

/** Adds the http:// a typed LAN address usually leaves out, as the TV does. */
export function completeHttpUrl(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return text;
  return 'http://' + text;
}
