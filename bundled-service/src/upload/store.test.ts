import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeId, UploadStore } from './store';

vi.mock('fs', { spy: true });

describe('sanitizeId', () => {
  it('slugs a file name and trims its leading and trailing dashes', () => {
    expect(sanitizeId('My List.m3u8')).toBe('my-list');
    expect(sanitizeId('--A  b!!--.m3u')).toBe('a-b');
    expect(sanitizeId('???')).toBe('playlist');
    expect(sanitizeId('-'.repeat(70) + 'x')).toBe('x');
    expect(sanitizeId('a'.repeat(59) + '-b')).toBe('a'.repeat(59) + '-');
  });

  it('trims a name with a long inner run of dashes in linear time', () => {
    const name = 'a' + '-'.repeat(80000) + 'b';
    const started = Date.now();
    expect(sanitizeId(name)).toBe('a' + '-'.repeat(59));
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('UploadStore', () => {
  const OLD = '#EXTM3U\n#EXTINF:-1,Alpha\nhttp://host/a\n';
  const NEW = '#EXTM3U\n#EXTINF:-1,Bravo\nhttp://host/b\n#EXTINF:-1,Charlie\nhttp://host/c\n';
  let dataDir: string;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-store-'));
  });
  afterEach(() => {
    vi.mocked(fs.writeFileSync).mockReset();
    vi.mocked(fs.renameSync).mockReset();
    vi.mocked(fs.unlinkSync).mockReset();
    fs.rmSync(dataDir, { recursive: true });
  });

  it('replaces an upload of the same name', () => {
    const store = new UploadStore(dataDir);
    store.save('list.m3u', OLD);
    const meta = store.save('list.m3u', NEW);

    expect(store.read('list')).toBe(NEW);
    expect(store.list()).toEqual([meta]);
    expect(fs.readdirSync(dataDir).sort()).toEqual(['list.json', 'list.m3u']);
  });

  it.each(['list.m3u', 'list.json'])('keeps the old upload when the disk fills up as it writes %s', async (name) => {
    const { writeFileSync } = await vi.importActual<typeof fs>('fs');
    const store = new UploadStore(dataDir);
    const old = store.save('list.m3u', OLD);
    vi.mocked(fs.writeFileSync).mockImplementation((file, data, options) => {
      const full = path.basename(String(file)).indexOf(name) === 0;
      writeFileSync(file, full ? String(data).slice(0, 20) : data, options);
      if (full) throw new Error('ENOSPC: no space left on device, write');
    });

    expect(() => store.save('list.m3u', NEW)).toThrow('ENOSPC');

    expect(store.read('list')).toBe(OLD);
    expect(store.list()).toEqual([old]);
    expect(fs.readdirSync(dataDir).sort()).toEqual(['list.json', 'list.m3u']);
  });

  // Fails the nth rename from now, and with `stopped` every later file change too,
  // as if the service had stopped there.
  async function failRename(nth: number, stopped = false) {
    const real = await vi.importActual<typeof fs>('fs');
    let calls = 0;
    const error = () => Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
    vi.mocked(fs.renameSync).mockImplementation((from, to) => {
      calls++;
      if (calls === nth || (stopped && calls > nth)) throw error();
      real.renameSync(from, to);
    });
    vi.mocked(fs.unlinkSync).mockImplementation((file) => {
      if (stopped && calls >= nth) throw error();
      real.unlinkSync(file);
    });
  }
  function restoreFs() {
    vi.mocked(fs.renameSync).mockReset();
    vi.mocked(fs.unlinkSync).mockReset();
  }

  it.each([
    ['setting the old playlist aside', 1],
    ['moving the new playlist', 2],
    ['moving the new metadata', 3],
  ])('keeps the old upload when %s fails', async (_step, nth) => {
    const store = new UploadStore(dataDir);
    const old = store.save('list.m3u', OLD);
    await failRename(nth);

    expect(() => store.save('list.m3u', NEW)).toThrow('EIO');

    expect(store.read('list')).toBe(OLD);
    expect(store.list()).toEqual([old]);
    expect(fs.readdirSync(dataDir).sort()).toEqual(['list.json', 'list.m3u']);
  });

  it.each([1, 2, 3])('brings the old upload back after the service stopped at move %i', async (nth) => {
    const old = new UploadStore(dataDir).save('list.m3u', OLD);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new UploadStore(dataDir);
    await failRename(nth, true);
    expect(() => store.save('list.m3u', NEW)).toThrow('EIO');
    expect(warn.mock.calls.join()).toContain('event=upload.recover_failed code=EIO');
    warn.mockRestore();
    restoreFs();

    const restarted = new UploadStore(dataDir);

    expect(restarted.read('list')).toBe(OLD);
    expect(restarted.list()).toEqual([old]);
    expect(fs.readdirSync(dataDir).sort()).toEqual(['list.json', 'list.m3u']);
  });

  it('keeps the new upload when the service stopped before removing the old playlist', () => {
    const meta = new UploadStore(dataDir).save('list.m3u', NEW);
    fs.writeFileSync(path.join(dataDir, 'list.m3u.old'), OLD);

    const restarted = new UploadStore(dataDir);

    expect(restarted.read('list')).toBe(NEW);
    expect(restarted.list()).toEqual([meta]);
    expect(fs.readdirSync(dataDir).sort()).toEqual(['list.json', 'list.m3u']);
  });

  it('leaves nothing behind when the metadata of a first upload cannot be moved', async () => {
    const store = new UploadStore(dataDir);
    await failRename(2);

    expect(() => store.save('list.m3u', NEW)).toThrow('EIO');

    expect(fs.readdirSync(dataDir)).toEqual([]);
  });
});
