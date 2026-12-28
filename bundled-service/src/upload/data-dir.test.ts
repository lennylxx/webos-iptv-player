import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveDataDir, UploadStore } from './store';

vi.mock('fs', { spy: true });

const FALLBACK = '/tmp/iptv-uploads';
const LIST = '#EXTM3U\n#EXTINF:-1,Alpha\nhttp://host/a\n';

describe('resolveDataDir', () => {
  let dataDir: string;
  let warn: { mock: { calls: unknown[][] } };

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-dir-'));
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(fs.mkdirSync).mockReset();
    vi.mocked(fs.readdirSync).mockReset();
    vi.mocked(fs.unlinkSync).mockReset();
    vi.mocked(fs.writeFileSync).mockReset();
    fs.rmSync(dataDir, { recursive: true });
  });

  // Only the last candidate can be written; no directory outside dataDir is read or touched.
  function refuseWrites(code: string) {
    const files = fs.readdirSync(dataDir);
    vi.mocked(fs.readdirSync).mockImplementation(dir => (dir === dataDir ? files : []) as never);
    vi.mocked(fs.mkdirSync).mockImplementation(() => undefined);
    vi.mocked(fs.unlinkSync).mockImplementation(() => undefined);
    vi.mocked(fs.writeFileSync).mockImplementation((file) => {
      if (path.dirname(String(file)) !== FALLBACK) throw Object.assign(new Error(code), { code });
    });
  }

  it('keeps to the uploads when their disk is full', () => {
    new UploadStore(dataDir).save('list.m3u', LIST);
    refuseWrites('ENOSPC');

    expect(resolveDataDir(dataDir)).toBe(dataDir);
    expect(warn.mock.calls.join()).toContain('event=upload.disk_full');
  });

  it('keeps to an upload whose replacement was cut short on a full disk', () => {
    new UploadStore(dataDir).save('list.m3u', LIST);
    fs.renameSync(path.join(dataDir, 'list.m3u'), path.join(dataDir, 'list.m3u.old'));
    fs.writeFileSync(path.join(dataDir, 'list.json.new'), '{');
    refuseWrites('ENOSPC');

    expect(resolveDataDir(dataDir)).toBe(dataDir);
  });

  it('uses a disk where clearing an interrupted upload made room', async () => {
    const { writeFileSync } = await vi.importActual<typeof fs>('fs');
    const part = path.join(dataDir, 'list.m3u.new');
    writeFileSync(part, LIST);
    vi.mocked(fs.mkdirSync).mockImplementation(() => undefined);
    vi.mocked(fs.writeFileSync).mockImplementation((file, data) => {
      if (path.dirname(String(file)) !== dataDir || fs.existsSync(part)) {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
      writeFileSync(file, data);
    });

    expect(resolveDataDir(dataDir)).toBe(dataDir);
    expect(warn.mock.calls.join()).not.toContain('event=upload.disk_full');
  });

  it('moves on from a full disk without uploads', () => {
    refuseWrites('ENOSPC');

    expect(resolveDataDir(dataDir)).toBe(FALLBACK);
  });

  it('moves on from uploads in a directory it may no longer write', () => {
    new UploadStore(dataDir).save('list.m3u', LIST);
    refuseWrites('EACCES');

    expect(resolveDataDir(dataDir)).toBe(FALLBACK);
  });
});
