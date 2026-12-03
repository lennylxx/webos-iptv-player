// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { loadMpegts as LoadMpegts } from './mpegts-loader';

type MpegtsNamespace = Awaited<ReturnType<typeof LoadMpegts>>;
let loadMpegts: typeof LoadMpegts;

beforeEach(async () => {
  vi.resetModules();
  ({ loadMpegts } = await import('./mpegts-loader'));
});

const scope = window as Window & { __mpegts?: MpegtsNamespace; mpegts?: MpegtsNamespace };
const SCRIPT = 'script[src="js/mpegts.js"]';

afterEach(() => {
  delete scope.__mpegts;
  delete scope.mpegts;
  document.querySelectorAll(SCRIPT).forEach(el => el.remove());
});

describe('mpegts.js loader', () => {
  it('uses the preview global without loading a script', async () => {
    const namespace = {} as MpegtsNamespace;
    scope.__mpegts = namespace;
    await expect(loadMpegts()).resolves.toBe(namespace);
    expect(document.querySelector(SCRIPT)).toBeNull();
  });

  it('loads the vendor script from the js directory once', async () => {
    const pending = loadMpegts();
    const again = loadMpegts();
    expect(document.querySelectorAll(SCRIPT)).toHaveLength(1);
    const namespace = {} as MpegtsNamespace;
    scope.mpegts = namespace;
    document.querySelector(SCRIPT)!.dispatchEvent(new Event('load'));
    await expect(pending).resolves.toBe(namespace);
    await expect(again).resolves.toBe(namespace);
  });

  // A failed load must not be cached, or every later TS channel would skip
  // mpegts.js and stop after a second or two in the native webOS pipeline.
  it('retries the script after a failed load', async () => {
    const failed = loadMpegts();
    document.querySelector(SCRIPT)!.dispatchEvent(new Event('error'));
    await expect(failed).rejects.toThrow('Failed to load js/mpegts.js');
    document.querySelector(SCRIPT)!.remove();
    const retry = loadMpegts();
    expect(document.querySelector(SCRIPT)).not.toBeNull();
    const namespace = {} as MpegtsNamespace;
    scope.mpegts = namespace;
    document.querySelector(SCRIPT)!.dispatchEvent(new Event('load'));
    await expect(retry).resolves.toBe(namespace);
  });
});
