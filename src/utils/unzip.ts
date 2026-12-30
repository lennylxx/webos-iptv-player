import type { UnzipFileFilter } from 'fflate';
import { maxSubtitleBytes } from './fetch-helper';
import { createLogger } from './logger';

const log = createLogger('Unzip');
const SUB_EXT = /\.(srt|vtt|ass|ssa)$/i;

// Unpacks the first subtitle alone: a small archive can hold far more than fits
// in a TV's memory.
function firstSubtitle(): UnzipFileFilter {
  let found = false;
  return file => !found
    && (found = SUB_EXT.test(file.name) && file.originalSize <= maxSubtitleBytes(file.name));
}

/** Extract the first subtitle file's UTF-8 text from a zip byte array. fflate is
 *  loaded lazily so a TV that never fetches a SubDL zip never bundles it in.
 *  Returns null when the archive has no usable subtitle entry or can't be read. */
export async function firstSubtitleFromZip(bytes: Uint8Array): Promise<{ name: string; text: string } | null> {
  try {
    const { unzipSync, strFromU8 } = await import('fflate');
    const files = unzipSync(bytes, { filter: firstSubtitle() });
    for (const name of Object.keys(files)) {
      if (SUB_EXT.test(name)) return { name, text: strFromU8(files[name]) };
    }
    return null;
  } catch (e) {
    log.warn('unzip failed:', e);
    return null;
  }
}

/** Like firstSubtitleFromZip but returns the raw bytes, so the caller can pick
 *  the text encoding (e.g. GB18030 for Chinese subs). Null when none/failure. */
export async function firstSubtitleBytesFromZip(bytes: Uint8Array): Promise<{ name: string; bytes: Uint8Array } | null> {
  try {
    const { unzipSync } = await import('fflate');
    const files = unzipSync(bytes, { filter: firstSubtitle() });
    for (const name of Object.keys(files)) {
      if (SUB_EXT.test(name)) return { name, bytes: files[name] };
    }
    return null;
  } catch (e) {
    log.warn('unzip (bytes) failed:', e);
    return null;
  }
}
