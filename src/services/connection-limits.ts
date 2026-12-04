import type { PlaylistEntry } from '../types';
import { createXtreamClient } from './xtream-client';

// The connection limit each playlist declares, kept per source so one never
// clears the other: an Xtream account's max_connections, and an M3U
// header's max-conn.
const accountLimits = new Map<string, number>();
const headerLimits = new Map<string, number>();
// Each account's current id and credentials, so an edited account reads
// again and an older answer never overwrites a newer one.
const accountKeys = new Map<string, string>();
const requested = new Set<string>();

function setLimit(limits: Map<string, number>, playlistId: string, max: number | undefined): void {
  if (max && max > 0) limits.set(playlistId, max);
  else limits.delete(playlistId);
}

export function noteConnectionLimit(playlistId: string, max: number | undefined): void {
  setLimit(headerLimits, playlistId, max);
}

// The tightest limit a channel's playlists declare; 0 when none does.
export function connectionLimit(playlistIds: readonly string[]): number {
  let tightest = 0;
  for (const id of playlistIds) {
    for (const max of [accountLimits.get(id), headerLimits.get(id)]) {
      if (max && (!tightest || max < tightest)) tightest = max;
    }
  }
  return tightest;
}

// Reads each Xtream account's limit once per session, in the background; an
// account the panel did not answer for reads again on the next playlist load.
export function requestXtreamConnectionLimits(entries: readonly PlaylistEntry[]): void {
  for (const entry of entries) {
    if (entry.source !== 'xtream' || !entry.xtream) continue;
    const key = [entry.id, entry.url, entry.xtream.username, entry.xtream.password].join('\n');
    if (requested.has(key)) continue;
    requested.add(key);
    accountKeys.set(entry.id, key);
    const credentials = { baseUrl: entry.url, ...entry.xtream };
    const unanswered = (): void => { requested.delete(key); };
    void createXtreamClient(credentials).getAccountInfo().then(info => {
      if (!info) unanswered();
      else if (accountKeys.get(entry.id) === key) setLimit(accountLimits, entry.id, info.maxConnections);
    }, unanswered);
  }
}

export function resetConnectionLimits(): void {
  accountLimits.clear();
  headerLimits.clear();
  accountKeys.clear();
  requested.clear();
}
