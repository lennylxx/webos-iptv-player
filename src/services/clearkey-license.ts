import { fetchFailureReason, fetchWithTimeout } from '../utils/fetch-helper';
import { FetchStopError } from '../utils/fetch-session';
import { clearKeysFromLicense } from './drm-config';

export type ClearKeyFetch =
  | { ok: true; keys: Record<string, string> }
  | { ok: false; reason: string };

function hexToBase64Url(hex: string): string {
  let binary = '';
  for (let i = 0; i < hex.length; i += 2) binary += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function requestHeaders(headers: Record<string, string>): Record<string, string> {
  const hasType = Object.keys(headers).some(name => name.toLowerCase() === 'content-type');
  return hasType ? { ...headers } : { 'Content-Type': 'application/json', ...headers };
}

/**
 * Asks a ClearKey license server for the keys of `keyIds` (hex) with a W3C
 * ClearKey license request, as a CDM would, and returns them as hex. Fails
 * unless the answer holds a key for every one of those IDs: Shaka plays
 * with these keys alone, so a missing one would leave a track undecryptable.
 */
export async function fetchClearKeys(
  url: string,
  keyIds: readonly string[],
  headers: Record<string, string>,
  timeout: number,
  signal?: AbortSignal,
): Promise<ClearKeyFetch> {
  let text: string;
  try {
    const response = await fetchWithTimeout(url, {
      method: 'POST',
      headers: requestHeaders(headers),
      body: JSON.stringify({ kids: keyIds.map(hexToBase64Url), type: 'temporary' }),
      signal,
    }, timeout);
    text = await response.text();
  } catch (error) {
    return { ok: false, reason: error instanceof FetchStopError ? error.reason : fetchFailureReason(error) };
  }
  let keys: Record<string, string> | null = null;
  try {
    keys = clearKeysFromLicense(JSON.parse(text));
  } catch {
    keys = null;
  }
  if (!keys) return { ok: false, reason: 'parse' };
  const found = keys;
  const missing = keyIds.filter(keyId => found[keyId] === undefined).length;
  if (missing === keyIds.length) return { ok: false, reason: 'no_key' };
  if (missing) return { ok: false, reason: 'partial' };
  return { ok: true, keys };
}
