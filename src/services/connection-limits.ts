import type { PlaylistEntry } from '../types';
import { createXtreamClient, type XtreamAccountInfo } from './xtream-client';
import { createLogger } from '../utils/logger';

const log = createLogger('ConnectionLimits');

// The connection limit each playlist declares, kept per source so one never
// clears the other: an Xtream account's max_connections, and an M3U
// header's max-conn.
const accountLimits = new Map<string, number>();
const headerLimits = new Map<string, number>();
// Each account's current id and credentials, so an edited account reads
// again and an older answer never overwrites a newer one.
type AccountRead = Promise<XtreamAccountInfo | null>;
interface Account {
  key: string;
  reported?: string;
  pending?: AccountRead;
  signal?: AbortSignal;
}
const accounts = new Map<string, Account>();

function accountKey(entry: PlaylistEntry): string {
  return JSON.stringify([entry.url, entry.xtream?.username, entry.xtream?.password]);
}

function setLimit(limits: Map<string, number>, playlistId: string, max: number | undefined): void {
  if (max && max > 0) limits.set(playlistId, max);
  else limits.delete(playlistId);
}

export function noteConnectionLimit(playlistId: string, max: number | undefined, source?: PlaylistEntry): void {
  const account = accounts.get(playlistId);
  if (account && source?.xtream && account.key !== accountKey(source)) return;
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

function readAccount(entry: PlaylistEntry, account: Account, signal?: AbortSignal): AccountRead {
  if (account.pending && !account.signal?.aborted) return account.pending;
  const credentials = { baseUrl: entry.url, ...entry.xtream! };
  const read = createXtreamClient(credentials).getAccountInfo(signal);
  account.pending = read;
  account.signal = signal;
  const finish = (info: XtreamAccountInfo | null): void => {
    if (account.pending !== read) return;
    account.pending = undefined;
    account.signal = undefined;
    if (signal?.aborted || accounts.get(entry.id) !== account) return;
    if (info) setLimit(accountLimits, entry.id, info.maxConnections);
    const outcome = !info ? 'unavailable' : !accountLimits.has(entry.id) ? 'undeclared'
      : info.maxConnections === 1 ? 'single' : 'multiple';
    if (account.reported === outcome) return;
    account.reported = outcome;
    log.info('Connection limit lookup', 'event=xtream.connection.limit', `outcome=${outcome}`,
      `header=${+headerLimits.has(entry.id)}`);
  };
  void read.then(finish, () => finish(null));
  return read;
}

// Keep the lookup for this load even if it settles before the playlist cache
// reports a miss. Auto needs fresh formats on each subsequent refresh.
export function requestXtreamConnectionLimits(entries: readonly PlaylistEntry[]): Map<string, AccountRead> {
  const reads = new Map<string, AccountRead>();
  for (const entry of entries) {
    if (entry.source !== 'xtream' || !entry.xtream) continue;
    const key = accountKey(entry);
    let account = accounts.get(entry.id);
    if (account?.key !== key) {
      headerLimits.delete(entry.id);
      accountLimits.delete(entry.id);
      account = { key };
      accounts.set(entry.id, account);
    }
    if (!accountLimits.has(entry.id)) reads.set(entry.id, readAccount(entry, account));
  }
  return reads;
}

export function autoAccountInfo(entry: PlaylistEntry, reads: Map<string, AccountRead>, signal?: AbortSignal): AccountRead {
  const account = accounts.get(entry.id);
  if (account?.key !== accountKey(entry)) return Promise.resolve(null);
  return reads.get(entry.id) ?? readAccount(entry, account, signal);
}

export function resetConnectionLimits(): void {
  accountLimits.clear();
  headerLimits.clear();
  accounts.clear();
}
