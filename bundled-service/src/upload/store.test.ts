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
});
