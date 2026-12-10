const SEPARATORS = /[\s.,:;!?¡¿'"`“”‘’«»()[\]{}\-–—_/\\|*#~+]+/g;
const SEPARATOR = /[\s.,:;!?¡¿'"`“”‘’«»()[\]{}\-–—_/\\|*#~+]/;
// Every separator, looked up rather than matched, for a whole guide's titles:
// the ASCII ones by table, the few others (wide spaces, quotes, dashes) by set.
const ASCII_SEPARATORS = new Uint8Array(128);
for (let code = 0; code < 128; code++) ASCII_SEPARATORS[code] = SEPARATOR.test(String.fromCharCode(code)) ? 1 : 0;
const WIDE_SEPARATORS = new Set<number>([
  0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
  0xa1, 0xbf, 0x201c, 0x201d, 0x2018, 0x2019, 0xab, 0xbb, 0x2013, 0x2014,
]);

/** Whether a code unit separates a title key's words, as `titleKey` folds them. */
export function isTitleKeySeparator(code: number): boolean {
  return code < 128 ? ASCII_SEPARATORS[code] === 1 : WIDE_SEPARATORS.has(code);
}

/** A title as the AI genre store keys it: case, spacing, and punctuation folded, so repeats of a show match. */
export function titleKey(title: string): string {
  return title.toLowerCase().replace(SEPARATORS, ' ').trim();
}

/**
 * Two independent 32-bit hashes of `titleKey(title)` (FNV-1a and DJB2-xor),
 * in one pass over the title; [0, 0] only for an empty key. The worker keeps
 * these for a whole guide, not the titles, so one hash colliding alone never
 * gives a title another's genre.
 */
export function titleKeyHashes(title: string): [number, number] {
  const out = new Uint32Array(2);
  writeTitleKeyHashes(title, out, 0);
  return [out[0], out[1]];
}

/** `titleKeyHashes` written into `out` at `at` and `at + 1`, for a guide's table. */
export function writeTitleKeyHashes(title: string, out: Uint32Array, at: number): void {
  const lower = title.toLowerCase();
  let first = 0x811c9dc5;
  let second = 5381;
  // A run of separators is one space, and none leads or trails.
  let gap = false;
  let started = false;
  for (let i = 0; i < lower.length; i++) {
    const code = lower.charCodeAt(i);
    if (isTitleKeySeparator(code)) {
      gap = started;
      continue;
    }
    if (gap) {
      first = Math.imul(first ^ 32, 0x01000193);
      second = Math.imul(second, 33) ^ 32;
      gap = false;
    }
    started = true;
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second, 33) ^ code;
  }
  out[at] = started ? (first >>> 0) || 1 : 0;
  out[at + 1] = started ? second >>> 0 : 0;
}
