import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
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
    restoreFs();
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

  const ioError = () => Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });

  async function failRename(nth: number) {
    const real = await vi.importActual<typeof fs>('fs');
    let renames = 0;
    vi.mocked(fs.renameSync).mockImplementation((from, to) => {
      if (++renames === nth) throw ioError();
      real.renameSync(from, to);
    });
  }

  // Fails every file change from the nth on, as if the service had stopped there.
  async function stopAt(nth: number) {
    const real = await vi.importActual<typeof fs>('fs');
    let changes = 0;
    const unlessStopped = <A extends unknown[]>(change: (...args: A) => void) => (...args: A) => {
      if (++changes >= nth) throw ioError();
      change(...args);
    };
    vi.mocked(fs.writeFileSync).mockImplementation(unlessStopped(real.writeFileSync));
    vi.mocked(fs.renameSync).mockImplementation(unlessStopped(real.renameSync));
    vi.mocked(fs.unlinkSync).mockImplementation(unlessStopped(real.unlinkSync));
  }

  function restoreFs() {
    vi.mocked(fs.writeFileSync).mockReset();
    vi.mocked(fs.renameSync).mockReset();
    vi.mocked(fs.unlinkSync).mockReset();
  }

  it('has both copies on disk before it moves a file', () => {
    const store = new UploadStore(dataDir);
    store.save('list.m3u', OLD);
    const opened = vi.mocked(fs.openSync).mockClear();
    const flushed = vi.mocked(fs.fsyncSync).mockClear();
    const moved = vi.mocked(fs.renameSync).mockClear();

    store.save('list.m3u', NEW);

    expect(opened.mock.calls.map(([file]) => path.basename(String(file)))).toEqual(['list.m3u.new', 'list.json.new']);
    expect(flushed.mock.calls.map(([fd]) => fd)).toEqual(opened.mock.results.map(result => result.value));
    expect(Math.max(...flushed.mock.invocationCallOrder)).toBeLessThan(Math.min(...moved.mock.invocationCallOrder));
  });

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
    await stopAt(2 + nth); // after writing the two copies
    expect(() => store.save('list.m3u', NEW)).toThrow('EIO');
    expect(warn.mock.calls.join()).toContain('event=upload.recover_failed code=EIO');
    warn.mockRestore();
    restoreFs();

    const restarted = new UploadStore(dataDir);

    expect(restarted.read('list')).toBe(OLD);
    expect(restarted.list()).toEqual([old]);
    expect(fs.readdirSync(dataDir).sort()).toEqual(['list.json', 'list.m3u']);
  });

  it.each([
    ['a first upload', [], [[], [[2, NEW]]]],
    ['a replacement', [OLD], [[[1, OLD]], [[2, NEW]]]],
  ])('leaves no mixed upload when the service stops in %s and again in its recovery', async (_name, stored, whole) => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => { vi.restoreAllMocks(); });
    for (let saveStop = 1; saveStop <= 6; saveStop++) {
      for (let recoveryStop = 1; recoveryStop <= 4; recoveryStop++) {
        const store = new UploadStore(dataDir);
        store.delete('list');
        for (const content of stored) store.save('list.m3u', content);
        await stopAt(saveStop);
        try { store.save('list.m3u', NEW); } catch { /* stopped */ }
        await stopAt(recoveryStop);
        new UploadStore(dataDir);
        restoreFs();

        const restarted = new UploadStore(dataDir);

        const found = restarted.list().map(meta => [meta.count, restarted.read(meta.id)]);
        expect(whole).toContainEqual(found);
        expect(fs.readdirSync(dataDir)).toHaveLength(found.length * 2);
      }
    }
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

  it('keeps a saved upload when its old playlist could not be removed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new UploadStore(dataDir);
    store.save('list.m3u', OLD);
    vi.mocked(fs.unlinkSync).mockImplementationOnce(() => { throw ioError(); });
    const meta = store.save('list.m3u', NEW);
    expect(warn.mock.calls.join()).toContain('event=upload.recover_failed code=EIO');
    warn.mockRestore();
    await failRename(1);

    expect(() => store.save('list.m3u', OLD)).toThrow('EIO');

    expect(store.read('list')).toBe(NEW);
    expect(store.list()).toEqual([meta]);
  });

  it('never pairs a playlist with metadata that a stopped delete left', async () => {
    const store = new UploadStore(dataDir);
    store.save('list.m3u', OLD);
    fs.unlinkSync(path.join(dataDir, 'list.m3u'));
    await failRename(2);

    expect(() => store.save('list.m3u', NEW)).toThrow('EIO');

    expect(fs.readdirSync(dataDir)).toEqual([]);
  });
});
