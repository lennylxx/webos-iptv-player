import * as fs from 'fs';
import * as path from 'path';
import { mkdirRecursive, stringEndsWith } from '../compat';
import { createLogger } from '../logger';
import type { UploadMeta } from '../shared/upload';

const log = createLogger('upload');


/**
 * Probe a list of candidate dirs and return the first writable one, or a full
 * one that holds uploads. The service install dir is read-only and /tmp is
 * wiped on reboot, so prefer persistent storage. Logs each probe so failures
 * are visible in the device log (you can curl /info or check the service
 * stdout to confirm).
 */
export function resolveDataDir(envOverride?: string): string {
  const candidates: string[] = [
    envOverride,
    '/media/internal/iptv-uploads',
    path.join(__dirname, 'uploads'),
    '/tmp/iptv-uploads',
  ].filter((candidate): candidate is string => !!candidate);

  for (const dir of candidates) {
    // Before the probe: clearing an interrupted upload may make room for it.
    const uploads = new UploadStore(dir);
    try {
      mkdirRecursive(dir);
      const probe = path.join(dir, '.probe');
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      log.info('resolveDataDir: using ' + dir);
      return dir;
    } catch (e) {
      // Its uploads still play, and can be deleted to make room.
      if ((e as NodeJS.ErrnoException).code === 'ENOSPC' && uploads.list().length > 0) {
        log.warn('event=upload.disk_full dir=' + dir);
        return dir;
      }
      log.info('resolveDataDir: candidate ' + dir + ' not writable: ' +
        (e instanceof Error ? e.message : String(e)));
    }
  }

  const fallback = '/tmp/iptv-uploads';
  try { mkdirRecursive(fallback); } catch { /* ignore */ }
  log.warn('resolveDataDir: all candidates failed, falling back to ' + fallback);
  return fallback;
}

export function sanitizeId(name: string): string {
  const base = String(name).replace(/\.m3u8?$/i, '');
  const dashed = base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  // A loop, not /^-+|-+$/, which rescans a long inner run of '-' from each dash.
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed.charAt(start) === '-') start++;
  while (end > start && dashed.charAt(end - 1) === '-') end--;
  const slug = dashed.slice(start, end).slice(0, 60);
  return isValidUploadId(slug) ? slug : 'playlist';
}

export function isValidUploadId(id: string): boolean {
  return /^[a-z0-9._-]{1,60}$/.test(id) && id !== '.' && id !== '..';
}

function countChannels(content: string): number {
  const matches = content.match(/^#EXTINF:/gm);
  return matches ? matches.length : 0;
}

function removeIfPresent(file: string): void {
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

// The disk may write a moved file's content long after the move, so a power cut
// in between would leave the file empty.
function writeToDisk(file: string, content: string): void {
  fs.writeFileSync(file, content, 'utf-8');
  const fd = fs.openSync(file, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export class UploadStore {
  constructor(private readonly dataDir: string) {
    this.recoverAll();
  }

  private storagePath(id: string, extension: '.json' | '.m3u'): string {
    if (!isValidUploadId(id)) throw new Error('Invalid upload id');
    const resolved = path.resolve(this.dataDir, id + extension);
    const root = path.resolve(this.dataDir) + path.sep;
    if (resolved.indexOf(root) !== 0) throw new Error('Invalid upload path');
    return resolved;
  }

  private metaPath(id: string): string {
    return this.storagePath(id, '.json');
  }

  private filePath(id: string): string {
    return this.storagePath(id, '.m3u');
  }

  // Copies are written first, so a full disk leaves the old pair whole. Moving
  // the metadata is the commit: until then, recover() brings the old pair back.
  private replace(id: string, content: string, meta: string): void {
    const m3u = this.filePath(id);
    const json = this.metaPath(id);
    this.recover(id);
    try {
      writeToDisk(m3u + '.new', content);
      writeToDisk(json + '.new', meta);
      if (fs.existsSync(m3u)) fs.renameSync(m3u, m3u + '.old');
      else removeIfPresent(json); // left by a delete that stopped partway
      fs.renameSync(m3u + '.new', m3u);
      fs.renameSync(json + '.new', json);
    } catch (e) {
      this.tryRecover(id);
      throw e;
    }
    this.tryRecover(id);
  }

  // Finishes or undoes a replacement that stopped at any step.
  private recover(id: string): void {
    const m3u = this.filePath(id);
    const json = this.metaPath(id);
    const committed = !fs.existsSync(json + '.new');
    if (fs.existsSync(m3u + '.old')) {
      if (committed) fs.unlinkSync(m3u + '.old');
      else fs.renameSync(m3u + '.old', m3u);
    }
    if (!committed && !fs.existsSync(json)) removeIfPresent(m3u); // a first upload
    removeIfPresent(m3u + '.new');
    removeIfPresent(json + '.new');
  }

  private tryRecover(id: string): void {
    try {
      this.recover(id);
    } catch (e) {
      log.warn('event=upload.recover_failed code=' +
        String((e as NodeJS.ErrnoException).code || 'unknown'));
    }
  }

  private recoverAll(): void {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.dataDir);
    } catch {
      return;
    }
    for (const file of entries) {
      const match = /^(.+)\.(?:m3u\.new|m3u\.old|json\.new)$/.exec(file);
      if (match && isValidUploadId(match[1])) this.tryRecover(match[1]);
    }
  }

  list(): UploadMeta[] {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.dataDir);
    } catch {
      return [];
    }
    const out: UploadMeta[] = [];
    for (const file of entries) {
      if (!stringEndsWith(file, '.json')) continue;
      try {
        const meta = JSON.parse(
          fs.readFileSync(path.join(this.dataDir, file), 'utf-8'),
        ) as UploadMeta;
        if (fs.existsSync(this.filePath(meta.id))) out.push(meta);
      } catch {
        // Skip malformed metadata.
      }
    }
    out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return out;
  }

  save(rawName: string, content: string): UploadMeta {
    if (!/#EXTM3U/.test(content) && !/^#EXTINF:/m.test(content)) {
      throw new Error('Not a valid M3U playlist (missing #EXTM3U/#EXTINF)');
    }
    const id = sanitizeId(rawName || 'playlist');
    const name = String(rawName || id).replace(/\.m3u8?$/i, '').trim() || id;
    const meta: UploadMeta = {
      id,
      name,
      count: countChannels(content),
      createdAt: Date.now(),
    };
    const m3uPath = this.filePath(id);
    const jsonPath = this.metaPath(id);
    this.replace(id, content, JSON.stringify(meta));
    log.info('wrote ' + m3uPath + ' (' + content.length + ' bytes)');
    log.info('wrote ' + jsonPath);
    return meta;
  }

  delete(id: string): boolean {
    let removed = false;
    for (const file of [this.filePath(id), this.metaPath(id)]) {
      try {
        fs.unlinkSync(file);
        log.info('removed ' + file);
        removed = true;
      } catch { /* file already gone */ }
    }
    return removed;
  }

  read(id: string): string {
    return fs.readFileSync(this.filePath(id), 'utf-8');
  }
}
