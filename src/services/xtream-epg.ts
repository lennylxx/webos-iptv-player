import { CONFIG } from '../config';
import type { Channel, Programme } from '../types';
import { isEnabledXtreamAccount } from '../utils/playlist';
import { StorageService } from './storage-service';
import { createXtreamClient, type XtreamArchiveListing } from './xtream-client';

type Kind = 'full' | 'short';
type Listing = Kind | 'archive';
interface Guide {
  expiresAt: number;
  programmes: Programme[];
  availability: Map<number, boolean> | null;
}

const cache = new Map<string, Guide>();
export type Prefetch = 'guide' | 'player' | 'live' | 'osd';
interface Job {
  id: string;
  key: string;
  kind: Kind;
  streamId: string;
  controller: AbortController;
  owners: Set<Prefetch>;
  confirmed: boolean;
  started: boolean;
  result: Promise<Guide | null>;
  finish: (guide: Guide | null) => void;
}

const pending = new Map<string, Job>();
let generation = 0;

function accountId(channel: Channel, kind: Listing): string {
  if (kind === 'archive') return channel.catchupAccountId ?? '';
  return channel.liveAccountId || channel.catchupAccountId || (channel.playlistIds.length === 1 ? channel.playlistIds[0] : '');
}

function listingId(channel: Channel, kind: Listing): string | undefined {
  if (kind === 'archive') return channel.catchupStreamId;
  return channel.liveStreamId ?? channel.catchupStreamId;
}

function keyFor(channel: Channel, kind: Listing): string {
  const streamId = listingId(channel, kind);
  if (!streamId) return '';
  const id = accountId(channel, kind);
  // Archive availability and full guide listings share a request only for the same stream.
  return id ? JSON.stringify([id, streamId, kind === 'archive' ? 'full' : kind]) : '';
}

function cached(channel: Channel, kind: Listing, now = Date.now()): Guide | undefined {
  const key = keyFor(channel, kind);
  const entry = cache.get(key);
  if (!entry || entry.expiresAt > now) return entry;
  cache.delete(key);
  return undefined;
}

function guideFrom(rows: XtreamArchiveListing[] | null, kind: Kind, askedAt = Date.now()): Guide {
  const programmes: Programme[] = [];
  const availability = new Map<number, boolean>();
  for (const row of rows ?? []) {
    // "No archive" for a program that had yet to end may only mean it was still
    // being recorded, and this listing outlives it.
    const settled = row.hasArchive || row.stop * 1000 <= askedAt;
    if (kind === 'full' && row.hasArchive !== null && settled) availability.set(row.start, row.hasArchive);
    if (row.title) programmes.push({
      start: new Date(row.start * 1000), stop: new Date(row.stop * 1000),
      title: row.title, description: row.description || '', category: '', icon: '',
    });
  }
  programmes.sort((a, b) => a.start.getTime() - b.start.getTime());
  return {
    programmes, availability: availability.size ? availability : null,
    expiresAt: Date.now() + (kind === 'full' ? CONFIG.XTREAM.ARCHIVE_TTL_MS : CONFIG.XTREAM.SHORT_EPG_TTL_MS),
  };
}

async function download(job: Job): Promise<Guide | null> {
  const { id, streamId, kind, controller: { signal } } = job;
  const account = StorageService.getPlaylists().find(item => item.id === id && isEnabledXtreamAccount(item));
  if (!account?.xtream) return guideFrom(null, kind);
  const client = createXtreamClient({ baseUrl: account.url, ...account.xtream });
  const askedAt = Date.now();
  const rows = kind === 'full'
    ? await client.getArchiveListings(streamId, signal)
    : await client.getShortEpg(streamId, signal);
  return signal.aborted ? null : guideFrom(rows, kind, askedAt);
}

function settle(job: Job, entry: Guide | null): void {
  if (pending.get(job.key) !== job) return;
  pending.delete(job.key);
  if (entry) {
    const now = Date.now();
    cache.forEach((value, id) => { if (value.expiresAt <= now) cache.delete(id); });
    if (cache.size >= CONFIG.XTREAM.EPG_CACHE_CHANNELS) cache.delete(cache.keys().next().value as string);
    cache.set(job.key, entry);
  }
  job.finish(entry);
  schedule(job.id);
}

function schedule(id: string): void {
  let active = 0;
  let next: Job | undefined;
  for (const job of pending.values()) {
    if (job.id !== id) continue;
    if (job.started) active++;
    else if (!next || (!next.confirmed && job.confirmed)) next = job;
  }
  if (!next || active >= CONFIG.XTREAM.EPG_CONCURRENCY) return;
  const job = next;
  job.started = true;
  void download(job).then(entry => settle(job, entry), () => settle(job, guideFrom(null, job.kind)));
}

function release(owner: Prefetch, keep = ''): void {
  for (const job of pending.values()) {
    if (job.key === keep || !job.owners.delete(owner) || job.confirmed || job.owners.size) continue;
    job.controller.abort();
    settle(job, null);
  }
}

async function load(channel: Channel, kind: Listing, owner?: Prefetch): Promise<Guide | null> {
  const key = keyFor(channel, kind);
  if (owner) release(owner, key);
  if (!key) return null;
  const hit = cached(channel, kind);
  if (hit) return hit;
  let job = pending.get(key);
  if (!job) {
    let finish!: Job['finish'];
    const result = new Promise<Guide | null>(resolve => { finish = resolve; });
    job = {
      key, id: accountId(channel, kind), streamId: listingId(channel, kind)!,
      kind: kind === 'archive' ? 'full' : kind, result, finish,
      owners: new Set(), confirmed: false, started: false, controller: new AbortController(),
    };
    pending.set(key, job);
  }
  if (owner) job.owners.add(owner);
  else job.confirmed = true;
  schedule(job.id);
  return job.result;
}

export const XtreamEpg = {
  sharesArchive(channel: Channel): boolean {
    return accountId(channel, 'archive') === accountId(channel, 'full')
      && listingId(channel, 'archive') === listingId(channel, 'full');
  },
  cached,
  load,
  release,
  async short(channel: Channel, owner?: Prefetch, needsShort?: () => boolean): Promise<Guide | null> {
    const epoch = generation;
    const loading = pending.get(keyFor(channel, 'full'));
    if (loading && owner) {
      release(owner, loading.key);
      loading.owners.add(owner);
    }
    const full = loading ? await loading.result : cached(channel, 'full');
    if (epoch !== generation || (loading && (!full || (owner && !loading.owners.has(owner))))) return null;
    const now = Date.now();
    if (needsShort ? !needsShort() : full?.programmes.some(p => p.start.getTime() <= now && p.stop.getTime() > now)) {
      return full ?? null;
    }
    return load(channel, 'short', owner);
  },
  clear(): void {
    generation++;
    pending.forEach(job => {
      job.controller.abort();
      job.finish(null);
    });
    pending.clear();
    cache.clear();
  },
};

export function archiveCacheSizeForTests(): number {
  return cache.size;
}
