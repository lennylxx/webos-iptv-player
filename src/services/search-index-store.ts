import { CONFIG } from '../config';
import { createLogger } from '../utils/logger';
import { retainAppWorker, runAppWorkerTask } from '../workers/app-worker-client';
import type { SearchIndexCandidate, SearchPrewarmResponse, SearchPrewarmSource } from '../workers/tasks';
import {
  onPlaylistCacheWritten,
  reserveSearchIndex,
  settleSearchIndex,
  type SearchIndexReservation,
} from './idb-cache';
import { onEpgCacheWritten } from './epg-service';
import { onCatalogListWritten } from './xtream-catalog';

const log = createLogger('SearchIndex');
let persistChain: Promise<void> = Promise.resolve();
// Index keys declined unstored, which the worker may offer again.
const declined = new Set<string>();
const declineListeners = new Set<() => void>();

// The keys declined since the last call, for the next index or prewarm request.
export function takeDeclinedIndexes(): string[] | undefined {
  if (!declined.size) return undefined;
  const keys: string[] = [];
  declined.forEach(key => keys.push(key));
  declined.clear();
  return keys;
}

function decline(candidates: SearchIndexCandidate[]): false {
  for (const candidate of candidates) declined.add(candidate.key);
  declineListeners.forEach(listener => listener());
  return false;
}

// The page reserves room for each index the worker built, then the worker
// writes the ones that fit. A failed write is dropped, never retried. The
// built indexes live only in that worker, so it must outlast the reservation.
// `wanted` says whether whoever built them still wants them stored: asked
// before taking them, before each reservation (which may evict), and before
// the worker is woken to write them. Resolves false when they were declined.
export function persistSearchIndexes(
  candidates: SearchIndexCandidate[] | undefined,
  wanted: () => boolean = () => true,
): Promise<boolean> {
  if (!candidates?.length) return persistChain.then(() => true);
  if (!wanted()) return Promise.resolve(decline(candidates));
  const release = retainAppWorker();
  const run = () => persistNow(candidates, wanted);
  const result = persistChain.then(run, run);
  persistChain = result.then(() => undefined, () => undefined);
  void persistChain.then(release, release);
  return result;
}

async function persistNow(candidates: SearchIndexCandidate[], wanted: () => boolean): Promise<boolean> {
  const reserved: Array<{
    candidate: SearchIndexCandidate;
    reservation: SearchIndexReservation;
  }> = [];
  const cancel = async (): Promise<false> => {
    // The room reserved goes back; nothing is written.
    for (const { candidate, reservation } of reserved) {
      await settleSearchIndex(candidate.key, reservation, false).catch(() => undefined);
    }
    return decline(candidates);
  };
  for (const candidate of candidates) {
    if (!wanted()) return cancel();
    try {
      const reservation = await reserveSearchIndex(candidate);
      if (reservation) reserved.push({ candidate, reservation });
    } catch (error) {
      log.warn(
        'Search index reservation failed',
        'event=search.index.persist.skipped',
        'reason=error',
        `bytes=${String(candidate.bytes)}`,
        error,
      );
    }
  }
  if (!wanted()) return cancel();
  if (!reserved.length) return true;
  let written: string[] = [];
  let failed: Array<{ key: string; reason: string }> = [];
  try {
    const response = await runAppWorkerTask('search.persist', {
      entries: reserved.map(({ candidate, reservation }) => ({
        key: candidate.key,
        prefix: candidate.prefix,
        fields: { ...reservation.fields },
      })),
    });
    written = response.written;
    failed = response.failed ?? [];
  } catch {
    failed = reserved.map(({ candidate }) => ({ key: candidate.key, reason: 'worker_failed' }));
  }
  let count = 0;
  let bytes = 0;
  let evicted = 0;
  for (const { candidate, reservation } of reserved) {
    const stored = written.indexOf(candidate.key) >= 0;
    await settleSearchIndex(candidate.key, reservation, stored).catch(() => undefined);
    evicted += reservation.evicted;
    if (stored) {
      count++;
      bytes += candidate.bytes;
      continue;
    }
    const failure = failed.find(entry => entry.key === candidate.key);
    log.warn(
      'Search index not stored',
      'event=search.index.persist.failed',
      `reason=${failure?.reason ?? 'not_written'}`,
      `bytes=${String(candidate.bytes)}`,
    );
  }
  if (count) {
    log.info(
      'Search index stored',
      'event=search.index.persist.completed',
      `count=${String(count)}`,
      `bytes=${String(bytes)}`,
      `evicted=${String(evicted)}`,
    );
  }
  return true;
}

interface IdleWindow {
  requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
}

function whenIdle(callback: () => void): void {
  const idle = (typeof window === 'undefined' ? undefined : window) as IdleWindow | undefined;
  if (idle && typeof idle.requestIdleCallback === 'function') {
    idle.requestIdleCallback(callback, { timeout: CONFIG.SEARCH.PREWARM_IDLE_TIMEOUT_MS });
  } else {
    setTimeout(callback, 0);
  }
}

/**
 * Builds and stores the Search index of each source in the app worker while
 * the UI is idle, so the next Search open reads prepared text. It holds the
 * worker only until the built indexes are stored; idle termination follows.
 */
export class SearchIndexPrewarmer {
  private scheduled = false;
  private running: Promise<void> | null = null;
  private again = false;
  // A build `blocked` put off, until unblocked() finds it free to run.
  private deferred = false;

  // `blocked`: playback or Search wants the worker to itself for now.
  constructor(
    private readonly sources: () => SearchPrewarmSource[],
    private readonly blocked: () => boolean = () => false,
  ) {}

  // What blocked the build may have stopped: one it put off runs now.
  unblocked(): void {
    if (!this.deferred || this.blocked()) return;
    this.deferred = false;
    this.schedule('deferred');
  }

  /**
   * Re-index whenever a source cache record is stored, or an index built for
   * one was declined, as when Search closed before storing it: the worker
   * that built it offers it again, once nothing blocks the store. That needs
   * the worker still alive when the idle callback runs; it idles out after
   * a second, so after Search then playback the prewarm usually rebuilds
   * from the source records instead, as it always has.
   */
  watchSourceWrites(): () => void {
    const onDecline = (): void => this.schedule('declined');
    declineListeners.add(onDecline);
    const stops = [
      () => { declineListeners.delete(onDecline); },
      onPlaylistCacheWritten(() => this.schedule('playlist')),
      onEpgCacheWritten(() => this.schedule('epg')),
      onCatalogListWritten((key) => {
        if (this.sources().some(source => source.key === key)) this.schedule('catalog');
      }),
    ];
    return () => stops.forEach(stop => stop());
  }

  schedule(reason: string): void {
    if (this.running) {
      this.again = true;
      return;
    }
    if (this.scheduled) return;
    this.scheduled = true;
    whenIdle(() => {
      this.scheduled = false;
      if (this.blocked()) {
        this.deferred = true;
        return;
      }
      // This run covers whatever a block put off.
      this.deferred = false;
      const done = (): void => {
        this.running = null;
        if (!this.again) return;
        this.again = false;
        this.schedule('repeat');
      };
      this.running = this.run(reason).then(done, done);
    });
  }

  private async run(reason: string): Promise<void> {
    const sources = this.sources();
    if (!sources.length) return;
    const startedAt = Date.now();
    try {
      const reoffer = takeDeclinedIndexes();
      const response: SearchPrewarmResponse = { persist: [] };
      for (const source of sources) {
        if (this.blocked()) {
          this.deferred = true;
          break;
        }
        const part = await runAppWorkerTask('search.prewarm', {
          sources: [source], ...(reoffer && source === sources[0] ? { reoffer } : {}),
        });
        for (const item of part.persist) response.persist.push(item);
        for (const item of part.skipped ?? []) (response.skipped ??= []).push(item);
      }
      const skipped = response.skipped ?? [];
      for (const entry of skipped) {
        log.info(
          'Search index prewarm skipped a source',
          'event=search.index.prewarm.skipped',
          `source=${entry.store}`,
          `reason=${entry.reason}`,
        );
      }
      log.info(
        'Search index prewarm completed',
        'event=search.index.prewarm.completed',
        `reason=${reason}`,
        `sources=${String(sources.length)}`,
        `built=${String(response.persist.length)}`,
        `skipped=${String(skipped.length)}`,
        `elapsedMs=${String(Date.now() - startedAt)}`,
      );
      // Declined once blocked: the build runs again when it no longer is.
      if (!await persistSearchIndexes(response.persist, () => !this.blocked())) this.deferred = true;
    } catch (error) {
      log.warn(
        'Search index prewarm failed',
        'event=search.index.prewarm.failed',
        `reason=${reason}`,
        `elapsedMs=${String(Date.now() - startedAt)}`,
        error,
      );
    }
  }
}
