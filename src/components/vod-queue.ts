import { CONFIG } from '../config';
import { ParentalControlService, vodParentalRequest } from '../services/parental-control';
import { StorageService } from '../services/storage-service';
import type { ResumeEntry, VodPlayback, VodQueueItem } from '../types';
import { extFromUrl } from '../utils/url';

// A finished title is marked watched and leaves Continue Watching, and a
// movie leaves Watchlist too; an episode that names its series also moves
// the series' place on.
export function finishVod(v: VodPlayback): void {
  if (v.kind === 'episode' && v.watchlistOwner) {
    advanceSeriesResume(v);
    return;
  }
  StorageService.setCatalogMark(v.accountId, v.kind, v.itemId, { watched: true });
  StorageService.clearResume(v.accountId, v.kind, v.itemId);
  if (v.kind === 'vod') StorageService.removeWatchlist(v.accountId, 'vod', v.itemId);
}

// A finished episode moves its series' place on: its point and the series'
// earlier ones go, a later episode keeps its progress, and the next episode
// holds the place even before it reaches RESUME_MIN_SECS. The final episode
// takes the series off Watchlist.
export function advanceSeriesResume(finished: VodPlayback): void {
  StorageService.setCatalogMark(finished.accountId, 'episode', finished.itemId, { watched: true });
  const owner = finished.watchlistOwner!;
  const at = finished.searchMeta;
  const next = finished.episodeQueue?.[0];
  let saved: ResumeEntry | null = null;
  for (const entry of StorageService.getResumeList(finished.accountId)) {
    if (entry.kind !== 'episode' || entry.watchlistOwner?.itemId !== owner.itemId) continue;
    if (entry.itemId === finished.itemId) continue;
    if (next && entry.itemId === next.itemId) {
      saved = entry;
      continue;
    }
    const later = at?.season !== undefined
      && at.episode !== undefined && entry.season !== undefined && entry.episode !== undefined
      && (entry.season > at.season || (entry.season === at.season && entry.episode > at.episode));
    if (!later) StorageService.clearResume(entry.accountId, 'episode', entry.itemId);
  }
  StorageService.clearResume(finished.accountId, 'episode', finished.itemId);
  if ((finished.episodeQueue?.length ?? 0) === 0) {
    StorageService.removeWatchlist(finished.accountId, owner.kind, owner.itemId);
  }
  if (!next || next.watchlistOwner?.itemId !== owner.itemId) return;
  StorageService.setResume({
    accountId: next.accountId, kind: 'episode', itemId: next.itemId,
    name: next.title, poster: next.poster, ext: extFromUrl(next.url),
    position: saved?.position ?? 0, duration: saved?.duration ?? 0, updatedAt: Date.now(),
    episodeQueue: finished.episodeQueue!.slice(1),
    watchlistOwner: next.watchlistOwner,
    season: next.searchMeta?.season,
    episode: next.searchMeta?.episode,
    imdbId: next.searchMeta?.imdbId,
    tmdbId: next.searchMeta?.tmdbId,
    categoryId: next.categoryId,
    categoryIds: next.categoryIds,
  }, { keepStart: true });
}

export function playbackQueue(v: VodPlayback): VodQueueItem[] | undefined {
  return v.kind === 'episode' ? v.episodeQueue : v.watchlistQueue;
}

// The queue was built when playback started; the unlock session it saw may have
// ended since. An episode stays: the PIN unlocked its whole series.
export function queuedItemConcealed(item: VodQueueItem): boolean {
  return item.kind === 'vod' && ParentalControlService.isConcealed(vodParentalRequest(item));
}

export function nextQueuedItem(v: VodPlayback): VodQueueItem | undefined {
  return playbackQueue(v)?.find(item => !queuedItemConcealed(item));
}

// What plays after a finished title: a series' next episode, or a Watchlist's
// next title that is not concealed, from the start.
export function upNextPlayback(finished: VodPlayback): VodPlayback | null {
  const isEpisodeQueue = finished.kind === 'episode';
  const queue = playbackQueue(finished);
  const next = nextQueuedItem(finished);
  if (!queue || !next) return null;
  const remaining = queue.slice(queue.indexOf(next) + 1);
  return {
    ...next,
    resumeSecs: 0,
    episodeQueue: isEpisodeQueue ? remaining : undefined,
    previousEpisodes: isEpisodeQueue ? [...(finished.previousEpisodes ?? []), queueItem(finished)] : undefined,
    watchlistQueue: isEpisodeQueue ? undefined : remaining,
    holdsSeriesPlace: isEpisodeQueue && !!next.watchlistOwner,
    onBack: finished.onBack,
  };
}

// The episode a CH+/CH- step lands on, from its own resume point; null at
// either end of the series.
export function skippedEpisode(v: VodPlayback, step: 1 | -1): VodPlayback | null {
  const after = v.episodeQueue ?? [];
  const before = v.previousEpisodes ?? [];
  const target = step > 0 ? after[0] : before[before.length - 1];
  if (!target) return null;
  const current = queueItem(v);
  const saved = StorageService.getResume(target.accountId, 'episode', target.itemId);
  return {
    ...target,
    resumeSecs: saved?.position ?? 0,
    episodeQueue: step > 0 ? after.slice(1) : [current, ...after],
    previousEpisodes: step > 0 ? [...before, current] : before.slice(0, -1),
    holdsSeriesPlace: true,
    onBack: v.onBack,
  };
}

export function sameParentalItem(a: VodQueueItem, b: VodQueueItem): boolean {
  return a.accountId === b.accountId && a.kind === b.kind && !!a.parentalItemId
    && a.parentalItemId === b.parentalItemId && a.categoryId === b.categoryId
    && (a.categoryIds === b.categoryIds || (!!a.categoryIds && a.categoryIds.length === b.categoryIds?.length
      && a.categoryIds.every((id, index) => id === b.categoryIds![index])));
}

function queueItem(v: VodPlayback): VodQueueItem {
  return {
    url: v.url, title: v.title, poster: v.poster, accountId: v.accountId, itemId: v.itemId,
    kind: v.kind, categoryId: v.categoryId, parentalItemId: v.parentalItemId,
    categoryIds: v.categoryIds,
    subtitles: v.subtitles, searchMeta: v.searchMeta, episodeTitle: v.episodeTitle,
    watchlistOwner: v.watchlistOwner,
  };
}

// The countdown on the up-next card before the next title starts.
export class UpNextCountdown {
  seconds = 0;
  // The PIN unlocked the whole series, so its next episode continues.
  authorized = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  isRunning(): boolean {
    return this.timer !== null;
  }

  start(authorized: boolean, onTick: () => void, onDone: () => void): void {
    this.authorized = authorized;
    this.seconds = CONFIG.PLAYER.UP_NEXT_COUNTDOWN;
    this.timer = setInterval(() => {
      this.seconds--;
      if (this.seconds <= 0) onDone();
      else onTick();
    }, 1000);
  }

  clear(): void {
    this.authorized = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.seconds = 0;
  }
}

// A CH skip waits to settle; the episode playing when it began decides the PIN.
export class EpisodeSkip {
  origin: VodPlayback | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  isSettling(): boolean {
    return this.timer !== null;
  }

  // Each press restarts the wait.
  settle(onSettled: () => void): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(onSettled, CONFIG.PLAYER.EPISODE_SKIP_SETTLE_MS);
  }

  // Stops the wait but keeps the origin, which marks the skip still pending.
  hold(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  clear(): void {
    this.hold();
    this.origin = null;
  }
}
