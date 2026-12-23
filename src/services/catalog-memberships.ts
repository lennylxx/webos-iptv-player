import type { PlaylistEntry, WatchlistKind } from '../types';
import { catalogMemberships } from '../utils/catalog-items';
import { runAppWorkerTask } from '../workers/app-worker-client';
import type { CatalogMembersResponse } from '../workers/tasks';
import { StorageService } from './storage-service';
import { isPartialCatalogList, loadAllSeries, loadAllVodStreams, syncAllSeries, syncAllVodStreams } from './xtream-catalog';

export async function loadCatalogMemberships(
  account: PlaylistEntry, kind: WatchlistKind, ids: string[], signal: AbortSignal, required: boolean,
) {
  const movies = kind === 'vod';
  const idField = movies ? 'streamId' : 'seriesId';
  const sync = movies ? syncAllVodStreams : syncAllSeries;
  const record = await sync(account, signal, required ? undefined : null);
  if (signal.aborted) return null;
  let summary: CatalogMembersResponse | null = null;
  if (record) {
    summary = await runAppWorkerTask('catalog.members', { record, idField, ids }).catch(() => null);
  }
  // Suggestions alone must not trigger a fan-out of category downloads.
  if (!summary && required && !signal.aborted) {
    const rows = movies ? await loadAllVodStreams(account, signal) : await loadAllSeries(account, signal);
    summary = { ...catalogMemberships(rows, idField, ids), complete: !isPartialCatalogList(rows) };
  }
  if (!summary || signal.aborted) return null;
  const members = new Map(summary.members);
  StorageService.rememberCatalogMemberships(account.id, kind, members);
  return { ...summary, members };
}
