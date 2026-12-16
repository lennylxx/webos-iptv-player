import type { PlaylistEntry } from '../types';
import { fetchWithTimeout } from '../utils/fetch-helper';
import { createLogger } from '../utils/logger';
import { genPlaylistId } from '../utils/playlist';
import { serviceBase } from './service-http';
import { StorageService } from './storage-service';
import { uploadIdFromUrl, uploadPath, type UploadListItem } from '../../shared/upload';
import { ROUTES } from '../../shared/routes';

const log = createLogger('Upload');

const TIMEOUT = 4000;

export { uploadIdFromUrl };

class UploadClientImpl {
  private requestId = 0;
  private appliedId = 0;
  private latestSync = Promise.resolve();

  /** Returns the stored uploads, or null if the service is unreachable. */
  async list(): Promise<UploadListItem[] | null> {
    const b = serviceBase();
    if (!b) {
      log.debug('list skipped: service port not yet known');
      return null;
    }
    try {
      const res = await fetchWithTimeout(`${b}${ROUTES.uploads}`, {}, TIMEOUT);
      if (!res.ok) {
        log.warn('list: HTTP', res.status);
        return null;
      }
      const items = (await res.json()) as UploadListItem[];
      return items.map((it) => ({
        ...it,
        url: it.url || `${b}${uploadPath(it.id)}`,
      }));
    } catch (e) {
      log.debug('list failed (service likely not running):', e);
      return null;
    }
  }

  /** Returns true only when the server confirms the upload was deleted. */
  async remove(id: string): Promise<boolean> {
    const b = serviceBase();
    if (!b) {
      log.debug('remove skipped: service port not yet known');
      return false;
    }
    try {
      const res = await fetchWithTimeout(`${b}${uploadPath(id)}`, { method: 'DELETE' }, TIMEOUT);
      if (!res.ok) {
        log.warn('remove: HTTP', res.status, 'for id', id);
        return false;
      }
      // A list requested before this deletion cannot restore the removed file.
      this.appliedId = this.requestId;
      return true;
    } catch (e) {
      log.warn('remove failed:', e);
      return false;
    }
  }

  /**
   * Sync uploaded playlists into stored playlists. Full sync (add + remove of
   * 'upload' entries) but only when the list loads successfully — never
   * reconcile-delete when the service is unreachable. User-entered playlists
   * (source !== 'upload') are never touched.
   */
  reconcile(): Promise<void> {
    // A Settings render and a service push can overlap. Both callers need
    // the newest snapshot before updating their views.
    const id = ++this.requestId;
    const sync: Promise<void> = this.list().then(async uploads => {
      if (this.latestSync !== sync) await this.latestSync;
      if (id <= this.appliedId) return;
      if (uploads === null) {
        log.info('LAN service unreachable — skipping upload reconcile');
        return;
      }
      this.applyUploads(uploads);
      this.appliedId = id;
    });
    this.latestSync = sync;
    return sync;
  }

  private applyUploads(uploads: UploadListItem[]): void {
    const existing = StorageService.getPlaylists();
    const manual = existing.filter((p) => p.source !== 'upload');
    const prevUpload = existing.filter((p) => p.source === 'upload');
    const uploadEntries: PlaylistEntry[] = uploads.map((u) => {
      const previous = prevUpload.find((p) => uploadIdFromUrl(p.url) === u.id);
      return {
        // The HTTP port can change after a service restart, so preserve identity
        // by the stable upload path id rather than the full serve URL.
        id: previous?.id ?? genPlaylistId(),
        name: u.name,
        url: u.url,
        source: 'upload',
        count: u.count,
        revision: u.createdAt,
        ...(previous?.enabled === false ? { enabled: false } : {}),
      };
    });

    const changed =
      prevUpload.length !== uploadEntries.length ||
      uploadEntries.some((u) => !prevUpload.some(
        (p) => p.url === u.url && p.name === u.name && p.count === u.count
          && p.revision === u.revision && p.enabled === u.enabled,
      ));

    if (!changed) {
      log.debug('Uploads already in sync:', uploadEntries.length);
      return;
    }

    StorageService.setPlaylists([...manual, ...uploadEntries]);
    log.info('Reconciled uploads:', uploadEntries.length, 'upload playlist(s)');
  }
}

export const UploadClient = new UploadClientImpl();
